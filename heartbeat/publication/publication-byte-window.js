// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { readRange } = require('../../core/durable/file-range');

// 打开时的一行可以远大于读缓冲。保留跨块记录，只有单条记录真的更长才扩大窗口。
class PublicationByteWindow {
  constructor(file, offset, length, fd, raw, blocks) {
    this.file = file;
    this.blocks = blocks;
    this.length = length;
    this.offset = offset;
    this.fd = fd;
    this.remaining = length;
    this.buffer = raw ?? Buffer.allocUnsafe(Math.min(64 * 1024, length));
    this.start = 0;
    this.end = raw?.length ?? 0;
  }
  peek(needed = 1) {
    if (this.end - this.start < needed && this.end - this.start < this.remaining) {
      const size = Math.min(this.remaining, Math.max(this.buffer.length, needed));
      const buffer = size > this.buffer.length ? Buffer.allocUnsafe(size) : this.buffer;
      const kept = this.buffer.copy(buffer, 0, this.start, this.end);
      const target = buffer.subarray(kept, size);
      if (this.blocks) this.blocks.read(this.fd, this.offset + kept, target);
      else readRange(this.fd, this.offset + kept, target);
      this.buffer = buffer;
      this.start = 0;
      this.end = size;
    }
    return this.buffer.subarray(this.start, this.end);
  }
  skip(bytes) {
    this.start += bytes;
    this.offset += bytes;
    this.remaining -= bytes;
  }
}

// 旧单行和新分块共用同一份解码和链验证。逐个解码对象，避免短字段切片钉住整行字符串。
// 其他合法的旧排版，或不符合这条快速路径的结构，交回普通 JSON 解析和既有校验。
const prefix = '{"state":"heartbeat-publication-ready","heartbeatPublications":[';
const prefixBytes = Buffer.from(prefix);
const originPrefix = '{"state":"heartbeat-publication-origin-snapshot","heartbeatPublicationOrigins":[';
const originBytes = Buffer.from(originPrefix);

function objectEnd(raw, start) {
  let depth = 0, string = false;
  for (let pos = start; pos < raw.length; pos++) {
    const byte = raw[pos];
    if (string) {
      if (byte === 92) pos++;
      else if (byte === 34) string = false;
    } else if (byte === 34) string = true;
    else if (byte === 123) depth++;
    else if (byte === 125 && --depth === 0) return pos + 1;
  }
  return -1;
}

function skipWhitespace(window) {
  while ([9, 10, 13, 32].includes(window.peek()[0])) window.skip(1);
}

function scanPublicationArray(window, visit, decoder) {
  const start = window.peek(prefixBytes.length);
  if (start.subarray(0, prefixBytes.length).equals(prefixBytes)) window.skip(prefixBytes.length);
  else {
    // 直接初始化的旧行还带 at。只匹配已知外壳，混有收件字段的行仍须走收件索引。
    if (window.length <= 65536) return false;
    const head = window.peek(512).toString('latin1', 0, 512);
    const match = /^[ \t\r]*\{[ \t\r]*(?:"at"[ \t\r]*:[ \t\r]*"[0-9T:.Z-]+"[ \t\r]*,[ \t\r]*)?"state"[ \t\r]*:[ \t\r]*"heartbeat-publication-ready"[ \t\r]*,[ \t\r]*"heartbeatPublications"[ \t\r]*:[ \t\r]*\[/u.exec(head);
    if (!match) return false;
    window.skip(match[0].length);
  }
  if (!scanObjects(window, visit, decoder)) return false;
  const raw = window.peek(window.remaining);
  const suffix = decoder ? decoder.decode(raw) : raw.toString('utf8');
  // 用占位键读尾部。遇到重复 state、重复数组（含转义键）或混合行，让普通解析器裁决。
  const entry = JSON.parse('{"":null' + suffix);
  if (Object.keys(entry).some(key => !['', 'heartbeatPublicationLegacyPending', 'heartbeatPublicationReconciliation'].includes(key))) return false;
  return entry;
}

function scanObjects(window, visit, decoder) {
  skipWhitespace(window);
  while (window.peek()[0] === 123) {
    let raw = window.peek(), end = objectEnd(raw, 0);
    while (end < 0 && raw.length < window.remaining) {
      raw = window.peek(Math.min(window.remaining, raw.length * 2 + 1));
      end = objectEnd(raw, 0);
    }
    if (end < 0) return false;
    const bytes = raw.subarray(0, end);
    const record = JSON.parse(decoder ? decoder.decode(bytes) : bytes.toString('utf8'));
    visit?.(record, bytes);
    window.skip(end);
    skipWhitespace(window);
    if (window.peek()[0] !== 44) break;
    window.skip(1);
    skipWhitespace(window);
    if (window.peek()[0] !== 123) return false;
  }
  if (window.peek()[0] !== 93) return false;
  window.skip(1);
  return true;
}

// 旧压缩器独占一行写入的来源快照。只接受原始外壳，混合行仍交回普通收件索引。
function scanOriginSnapshot(window, visit, decoder) {
  if (!window.peek(originBytes.length).subarray(0, originBytes.length).equals(originBytes)) return false;
  window.skip(originBytes.length);
  if (!scanObjects(window, visit, decoder) || window.peek()[0] !== 125) return false;
  window.skip(1);
  skipWhitespace(window);
  return window.remaining === 0;
}

// 只验证 JSON 外壳和数组元素，供修尾与只读活动视图使用，不建立发信投影。
function completePublicationRow(fd, offset, length) {
  if (length <= 65536) return false;
  try {
    const window = new PublicationByteWindow(null, offset, length, fd);
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    return scanOriginSnapshot(window, null, decoder)
      || (window.offset === offset && Boolean(scanPublicationArray(window, null, decoder)));
  } catch (error) {
    if (error instanceof SyntaxError || error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') return false;
    throw error;
  }
}

module.exports = { PublicationByteWindow, scanPublicationArray, completePublicationRow, prefix, scanOriginSnapshot, originPrefix };

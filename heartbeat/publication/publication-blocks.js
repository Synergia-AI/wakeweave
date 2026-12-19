// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 大快照仍是同一笔事务。每行只承载 64 KiB 原字节，最后一行提交块序列的摘要和原长。
// 故意沿用 heartbeatPublications 字段，旧读者会把不认识的编码判为不可用，不能误开空账。
const { createHash, hash } = require('node:crypto');
const { deflateSync, inflateSync } = require('node:zlib');
const { readRange } = require('../../core/durable/file-range');

const blockSize = 64 * 1024;
// 保留小型跨读缓冲的原格式，旧的离线检查和回退工具仍可直接查阅。
const inlineLimit = 4 * blockSize;
const blockState = 'heartbeat-publication-block';
const readyState = 'heartbeat-publication-ready';
const invalid = () => new Error('heartbeat_publication_blocks_invalid');

class PublicationBlocks {
  constructor() {
    this.blocks = [];
    this.digest = createHash('sha256');
  }
  add(entry, raw, offset) {
    if (entry.index !== this.blocks.length || typeof entry.heartbeatPublications !== 'string'
        || raw.length > 96 * 1024) throw invalid();
    const digest = hash('sha256', raw, 'buffer');
    this.digest.update(digest);
    this.blocks.push({ offset, length: raw.length, digest });
  }
  finish(length) {
    if (!Number.isSafeInteger(length) || length <= blockSize || Math.ceil(length / blockSize) !== this.blocks.length) {
      throw invalid();
    }
    this.length = length;
    return { version: 2, length, digest: this.digest.digest('hex') };
  }
  verify(entry) {
    const meta = entry.heartbeatPublications;
    if (entry.state !== readyState || meta?.version !== 2 || meta.digest !== this.finish(meta.length).digest) throw invalid();
  }
  // 只缓存最后一个解压块。冷读先核对磁盘上的原字节，不能因缓存掩盖原件被换掉。
  load(fd, index) {
    const block = this.blocks[index];
    if (!block) throw invalid();
    const raw = readRange(fd, block.offset, Buffer.allocUnsafe(block.length));
    if (!hash('sha256', raw, 'buffer').equals(block.digest)) throw Error('durable_inbox_record_changed');
    if (this.cached?.index === index) return this.cached.data;
    const base64 = JSON.parse(raw.toString('utf8')).heartbeatPublications;
    const data = inflateSync(Buffer.from(base64, 'base64'), { maxOutputLength: blockSize });
    if (data.length !== Math.min(this.length - index * blockSize, blockSize)) throw invalid();
    this.cached = { index, data };
    return data;
  }
  read(fd, offset, target, scan) {
    let written = 0;
    while (written < target.length) {
      const index = Math.floor(offset / blockSize);
      const data = scan?.index === index ? scan.data : this.load(fd, index);
      if (scan && scan.index !== index) {
        scan.index = index;
        scan.data = data;
      }
      const count = data.copy(target, written, offset % blockSize);
      if (!count) throw invalid();
      written += count;
      offset += count;
    }
  }
}

class PublicationWriter {
  constructor(offset, appendLine) {
    this.appendLine = appendLine;
    this.offset = offset;
    this.blocks = new PublicationBlocks();
    this.buffer = Buffer.allocUnsafe(inlineLimit);
    this.length = 0;
    this.used = 0;
  }
  emit(bytes) {
    const encoded = deflateSync(bytes, { level: 3 });
    const entry = { state: blockState, index: this.blocks.blocks.length, heartbeatPublications: encoded.toString('base64') };
    const line = JSON.stringify(entry);
    const raw = Buffer.from(line);
    this.blocks.add(entry, raw, this.offset);
    this.appendLine(line);
    this.offset += raw.length + 1;
  }
  flush() {
    for (let start = 0; start < this.used; start += blockSize) {
      this.emit(this.buffer.subarray(start, Math.min(this.used, start + blockSize)));
    }
    this.used = 0;
  }
  write(bytes) {
    let pos = 0;
    while (pos < bytes.length) {
      if (this.used === inlineLimit) this.flush();
      const count = bytes.copy(this.buffer, this.used, pos);
      this.used += count;
      this.length += count;
      pos += count;
    }
  }
  end() {
    // 小账保持旧字节，活动、来源、单条事件仍走原来的 JSONL。
    if (this.length <= inlineLimit) {
      this.appendLine(this.buffer.toString('utf8', 0, this.used));
      return null;
    }
    this.flush();
    this.appendLine(JSON.stringify({ state: readyState, heartbeatPublications: this.blocks.finish(this.length) }));
    return this.blocks;
  }
}

module.exports = { inlineLimit, blockState, PublicationBlocks, PublicationWriter };

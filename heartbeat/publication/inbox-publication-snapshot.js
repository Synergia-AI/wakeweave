// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { PublicationByteWindow } = require('./publication-byte-window');
const { PublicationIndex, PublicationPositions } = require('./inbox-publication-index');
const { validatePublicationRecord, isNewPublication } = require('./heartbeat-inbox-publication');

// 压缩器写出的长数组仍是一行 JSON。逐个解码对象，避免短字段切片钉住整行字符串。
// 其他合法的旧排版，或不符合这条快速路径的结构，交回普通 JSON 解析和既有校验。
const prefix = '{"state":"heartbeat-publication-ready","heartbeatPublications":[';
const prefixBytes = Buffer.from(prefix);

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

function restorePublicationSnapshot(window, heartbeat) {
  if (heartbeat.heartbeatPublicationReady || heartbeat.publications.length
      || !window.peek(prefixBytes.length).subarray(0, prefixBytes.length).equals(prefixBytes)) return false;
  window.skip(prefixBytes.length);
  const pending = new PublicationIndex();
  let invalid = false;
  while (window.peek()[0] === 123) {
    let raw = window.peek(), end = objectEnd(raw, 0);
    while (end < 0 && raw.length < window.remaining) {
      raw = window.peek(Math.min(window.remaining, raw.length * 2 + 1));
      end = objectEnd(raw, 0);
    }
    if (end < 0) return false;
    const bytes = raw.subarray(0, end);
    const record = JSON.parse(bytes.toString('utf8'));
    // 整行都是事务。即使某条语义失效也继续解码，坏 JSON 仍归收件账的坏行策略。
    if (!invalid) {
      try {
        validatePublicationRecord(record, heartbeat.heartbeatPublicationOrigins);
        if (record.type === 'bridge_publication_adopted') return false;
        const prior = pending.ids.get(record.id);
        if (isNewPublication(record, prior, pending.length + 1, pending.lastHash)) {
          pending.add(record, { file: window.file, offset: window.offset, bytes });
        }
      } catch (_) { invalid = true; }
    }
    window.skip(end);
    if (window.peek()[0] !== 44) break;
    window.skip(1);
    if (window.peek()[0] !== 123) return false;
  }
  if (window.peek()[0] !== 93) return false;
  window.skip(1);
  if (!/^[ \t\r\n]*\}[ \t\r\n]*$/.test(window.peek(window.remaining).toString('utf8'))) return false;
  if (invalid) heartbeat.heartbeatPublicationUnavailable = true;
  else {
    heartbeat.publications = pending;
    heartbeat.heartbeatPublicationReady = true;
  }
  return true;
}

// 普通 JSON 已由调用方完整解析。按顶层成员寻找实际值，允许转义键、重复键和旧排版。
function skipSpace(raw, pos) {
  while ([9, 10, 13, 32].includes(raw[pos])) pos++;
  return pos;
}
function valueEnd(raw, start) {
  let depth = 0, string = false;
  for (let pos = start; pos < raw.length; pos++) {
    const byte = raw[pos];
    if (string) {
      if (byte === 92) pos++;
      else if (byte === 34) {
        string = false;
        if (!depth) return pos + 1;
      }
    } else if (byte === 34) string = true;
    else if (byte === 123 || byte === 91) depth++;
    else if (byte === 125 || byte === 93) {
      if (!depth) return pos;
      if (!--depth) return pos + 1;
    } else if (!depth && byte === 44) return pos;
  }
  return raw.length;
}
function publicationLocations(entry, source) {
  if (!source || !entry.heartbeatPublication && !Array.isArray(entry.heartbeatPublications)) return;
  const { raw, file, offset } = source;
  const single = entry.state === 'heartbeat-publication-event';
  const key = single ? 'heartbeatPublication' : 'heartbeatPublications';
  let pos = skipSpace(raw, skipSpace(raw, 0) + 1), start;
  while (raw[pos] === 34) {
    const end = valueEnd(raw, pos);
    const name = JSON.parse(raw.toString('utf8', pos, end));
    pos = skipSpace(raw, skipSpace(raw, end) + 1);
    if (name === key) start = pos;
    pos = skipSpace(raw, valueEnd(raw, pos));
    if (raw[pos] !== 44) break;
    pos = skipSpace(raw, pos + 1);
  }
  if (start === undefined) return;
  const locations = new Map();
  pos = single ? start : skipSpace(raw, start + 1);
  for (const record of single ? [entry.heartbeatPublication] : entry.heartbeatPublications) {
    const end = valueEnd(raw, pos);
    locations.set(record, { file, offset: offset + pos, bytes: raw.subarray(pos, end) });
    pos = skipSpace(raw, skipSpace(raw, end) + 1);
  }
  return locations;
}

// 提前算好新位置，只有原子替换成功后才能切换活索引；失败时旧位置仍可用。
function encodePublicationSnapshot(entry, file, offset, publish, index) {
  if (entry.state !== 'heartbeat-publication-ready' || entry.heartbeatPublications !== index.records) return JSON.stringify(entry);
  const suffix = JSON.stringify({ ...entry, heartbeatPublications: [] });
  if (!suffix.startsWith(prefix + ']')) return JSON.stringify(entry);
  const positions = new PublicationPositions();
  let pos = offset + prefixBytes.length;
  const lines = [];
  for (let slot = 0; slot < index.length; slot++) {
    const line = JSON.stringify(index.positions.read(slot));
    const bytes = Buffer.from(line);
    positions.locate(slot, file, pos, bytes);
    pos += bytes.length + 1;
    lines.push(line);
  }
  publish.push(() => index.publishPositions(positions));
  return prefix + lines.join(',') + suffix.slice(prefix.length);
}

module.exports = { PublicationByteWindow, restorePublicationSnapshot, encodePublicationSnapshot, publicationLocations };

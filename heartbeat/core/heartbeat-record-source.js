// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');

// 每条记录的头部对象保持身份稳定，供 seq、类型、run 及脑子检查点共用。
// 原账仅追加。按位置重读时仍以首次验证的哈希为准，拒绝截断、替换或篡改的原件。
function readPayload(file, offset, length, expected, scratch) {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = length <= scratch.length ? scratch.subarray(0, length) : Buffer.allocUnsafe(length);
    let pos = 0;
    while (pos < length) {
      const read = fs.readSync(fd, buffer, pos, length - pos, offset + pos);
      if (!read) throw new Error('heartbeat_journal_integrity_failure');
      pos += read;
    }
    if (crypto.hash('sha256', buffer, 'base64') !== expected) throw new Error('heartbeat_journal_integrity_failure');
    return JSON.parse(buffer.toString('utf8')).payload;
  } finally { fs.closeSync(fd); }
}

class HeartbeatRecordSource {
  constructor() {
    this.recent = new Map();
    this.bytes = 0;
    this.scratch = Buffer.allocUnsafe(64 * 1024);
  }
  load(seq, file, offset, length, expected) {
    if (this.recent.has(seq)) return this.recent.get(seq).payload;
    const payload = readPayload(file, offset, length, expected, this.scratch);
    this.remember(seq, length, payload);
    return payload;
  }
  remember(seq, length, payload) {
    const budget = 2 * 1024 * 1024;
    if (length > budget) return;
    while (this.bytes + length > budget || this.recent.size >= 64) {
      const first = this.recent.keys().next().value;
      this.bytes -= this.recent.get(first).length;
      this.recent.delete(first);
    }
    this.recent.set(seq, { length, payload });
    this.bytes += length;
  }
  bind(record, file, offset, length, digest) {
    if (!Object.hasOwn(record, 'payload')) return;
    // getter 单独建立，闭包不捕获尚未释放的原文。
    const { seq } = record;
    Object.defineProperty(record, 'payload', { enumerable: true, configurable: true,
      get: this.load.bind(this, seq, file, offset, length, digest) });
  }
}
module.exports = { HeartbeatRecordSource };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');

// 只读打开时划定的区间，短读继续，提前 EOF 不能当成完整记录。
function readRange(fd, offset, target) {
  let pos = 0;
  while (pos < target.length) {
    const n = fs.readSync(fd, target, pos, target.length - pos, offset + pos);
    if (!n) throw Error('durable_inbox_record_changed');
    pos += n;
  }
  return target;
}
// 收件账只在迭代当前行时使用缓冲。跨块行交还位置，发布快照可自行按记录续读。
function* inboxLines(fd, size, from = 0) {
  const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, size - from));
  let start = from, offset = from;
  while (offset < size) {
    const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!count) throw Error('durable_inbox_record_changed');
    const chunk = buffer.subarray(0, count);
    let end = chunk.indexOf(10);
    while (end !== -1) {
      const length = offset + end - start;
      const raw = start < offset ? null : chunk.subarray(start - offset, end);
      yield { raw, offset: start, length };
      start = offset + end + 1;
      end = chunk.indexOf(10, end + 1);
    }
    offset += count;
  }
  if (start < offset) yield { raw: null, offset: start, length: offset - start };
}
module.exports = { readRange, inboxLines };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');

// 固定打开时的边界；跨块的 UTF-8 字符和残行保留原字节。提前退出由调用方关闭 fd。
function* fileLines(fd, size = fs.fstatSync(fd).size, offset = 0, scratch = null) {
  let start = offset, pieces = [];
  // 调用方给了工作区时，raw 只在本次迭代有效；跨块行也复用独立的拼接区。
  // 默认返回的行仍可在迭代结束后保留，既有读者无需改变所有权。
  let carry = scratch && Buffer.allocUnsafe(scratch.length), used = 0;
  function extend(part) {
    if (used + part.length > carry.length) {
      const grown = Buffer.allocUnsafe(Math.max(used + part.length, carry.length * 2));
      carry.copy(grown, 0, 0, used);
      carry = grown;
    }
    part.copy(carry, used);
    used += part.length;
  }
  while (offset < size) {
    const chunk = scratch || Buffer.allocUnsafe(Math.min(64 * 1024, size - offset));
    const read = fs.readSync(fd, chunk, 0, Math.min(chunk.length, size - offset), offset);
    if (!read) break;
    offset += read;
    let pos = 0;
    while (pos < read) {
      const end = chunk.subarray(pos, read).indexOf(10);
      if (end < 0) {
        const tail = chunk.subarray(pos, read);
        if (scratch) extend(tail);
        else pieces.push(tail);
        break;
      }
      const part = chunk.subarray(pos, pos + end);
      let raw = part;
      if (used) {
        extend(part);
        raw = carry.subarray(0, used);
      } else if (pieces.length) raw = Buffer.concat([...pieces, part]);
      yield { raw, offset: start, terminated: true };
      start += raw.length + 1;
      pos += end + 1;
      pieces = [];
      used = 0;
    }
  }
  if (used) yield { raw: carry.subarray(0, used), offset: start, terminated: false };
  if (pieces.length) yield { raw: Buffer.concat(pieces), offset: start, terminated: false };
}

// 独立扫描一个路径。只读打开时的范围，避免把并发截短后的前缀误当成完整账本。
function* readFileLines(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    let end = 0;
    for (const row of fileLines(fd, size)) {
      end = row.offset + row.raw.length + Number(row.terminated);
      yield row;
    }
    if (end !== size) throw Error('读取时账本已截短');
  } finally { fs.closeSync(fd); }
}

module.exports = { fileLines, readFileLines };

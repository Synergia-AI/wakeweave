// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const fs = require('node:fs');
const MAX_IN_MEMORY_TAIL_BYTES = 4 * 1024 * 1024;
// Only inspect the final record if its LF is missing. Keep all existing bytes.
function tailBytes(fd, size, completeRow) {
  if (!size) return null;
  const last = Buffer.alloc(1);
  if (fs.readSync(fd, last, 0, 1, size - 1) !== 1) throw Error('JSONL tail changed');
  if (last[0] === 10) return null;
  let start = 0, end = size;
  while (end > 0) {
    const n = Math.min(8192, end), block = Buffer.alloc(n);
    if (fs.readSync(fd, block, 0, n, end - n) !== n) throw Error('JSONL tail changed');
    const split = block.lastIndexOf(10);
    if (split >= 0) { start = end - n + split + 1; break; }
    end -= n;
  }
  const length = size - start;
  if (completeRow?.(fd, start, length)) return { start, complete: true };
  if (length > MAX_IN_MEMORY_TAIL_BYTES) return { start, length, oversized: true };
  const tail = Buffer.alloc(length);
  if (fs.readSync(fd, tail, 0, tail.length, start) !== tail.length) throw Error('JSONL tail changed');
  return { start, length, tail };
}
function jsonlAppendSeparator(fd, end = fs.fstatSync(fd).size, completeRow) {
  const row = tailBytes(fd, end, completeRow);
  if (!row) return '';
  if (row.complete) return '\n';
  if (row.oversized) throw Error('JSONL tail exceeds safe inspection limit');
  const raw = new TextDecoder('utf-8', {fatal:true}).decode(row.tail).trim();
  if (raw) {
    const v = JSON.parse(raw);
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw Error('Invalid JSONL record');
  }
  return '\n';
}
// 写到一半被杀（OOM/SIGKILL/断电）会在末尾留下没写完的半行：没有换行、解析不了。
// 末行仍是合法 JSON、仅缺换行时不能视作残行，只用 jsonlAppendSeparator 补换行。
// 其余情况一律不认，由调用方照旧 fail-closed。jsonlAppendSeparator 自己不调这些，只有明确调用的地方才会截。
function isTornJsonlTail(tail) {
  try {
    const raw = new TextDecoder('utf-8', {fatal:true}).decode(tail).trim();
    if (raw) JSON.parse(raw);
    return false;
  } catch (_) { return true; }
}
// 半行原样存成证据文件（先落盘），返回证据路径；存不下就抛错，调用方什么都不截。
function saveTornTailEvidence(filePath, tail) {
  const evidence = `${filePath}.torn-tail-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
  const out = fs.openSync(evidence, 'wx', 0o600);
  try {
    if (Buffer.isBuffer(tail)) {
      let offset = 0;
      while (offset < tail.length) {
        const written = fs.writeSync(out, tail, offset, tail.length - offset);
        if (written <= 0) throw Object.assign(new Error('torn tail evidence short write'), { code: 'EIO' });
        offset += written;
      }
    } else if (tail && Number.isInteger(tail.fd) && Number.isSafeInteger(tail.start) && Number.isSafeInteger(tail.length)) {
      const chunk = Buffer.allocUnsafe(Math.min(65536, Math.max(1, tail.length)));
      let remaining = tail.length;
      let pos = tail.start;
      while (remaining > 0) {
        const read = fs.readSync(tail.fd, chunk, 0, Math.min(chunk.length, remaining), pos);
        if (read <= 0) throw new Error('JSONL tail changed');
        let off = 0;
        while (off < read) {
          const written = fs.writeSync(out, chunk, off, read - off);
          if (written <= 0) throw Object.assign(new Error('torn tail evidence short write'), { code: 'EIO' });
          off += written;
        }
        pos += read;
        remaining -= read;
      }
    } else {
      throw new Error('Invalid torn tail payload');
    }
    fs.fsyncSync(out);
  } finally { fs.closeSync(out); }
  return evidence;
}
// 写入方在追加前用：半行存证据后把主文件截到最后一个完整行（这半行从没进过内存索引）。
function tornJsonlTail(fd, size, completeRow) {
  const row = tailBytes(fd, size, completeRow);
  if (!row || row.complete) return null;
  if (row.oversized) return row;
  return row.tail && isTornJsonlTail(row.tail) ? row : null;
}
function repairTornJsonlTail(fd, filePath, log = () => {}, completeRow) {
  const damaged = tornJsonlTail(fd, fs.fstatSync(fd).size, completeRow);
  if (!damaged) return null;
  const { start, tail } = damaged;
  const bytes = tail ? tail.length : damaged.length;
  const evidence = saveTornTailEvidence(filePath, tail || { fd, start, length: bytes });
  fs.ftruncateSync(fd, start);
  fs.fsyncSync(fd);
  log(`[spool] ${require('node:path').basename(filePath)} 末尾有一段没写完的半行（${bytes} 字节），原样存到 ${evidence}，主文件截到最后一个完整行后继续追加`);
  return { evidence, offset: start, bytes };
}
module.exports = { jsonlAppendSeparator, isTornJsonlTail, saveTornTailEvidence, tornJsonlTail, repairTornJsonlTail, MAX_IN_MEMORY_TAIL_BYTES };

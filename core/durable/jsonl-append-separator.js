// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const fs = require('node:fs');
// Only inspect the final record if its LF is missing. Keep all existing bytes.
function jsonlAppendSeparator(fd, end = fs.fstatSync(fd).size) {
  if (!end) return '';
  const last = Buffer.alloc(1);
  if (fs.readSync(fd, last, 0, 1, end - 1) !== 1) throw Error('JSONL tail changed');
  if (last[0] === 10) return '';
  const pieces = [];
  while (end > 0) {
    const n = Math.min(8192, end), block = Buffer.alloc(n);
    if (fs.readSync(fd, block, 0, n, end - n) !== n) throw Error('JSONL tail changed');
    const split = block.lastIndexOf(10);
    pieces.push(block.subarray(split + 1)); end -= n;
    if (split >= 0) break;
  }
  const raw = new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(pieces.reverse())).trim();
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
    let offset = 0;
    while (offset < tail.length) {
      const written = fs.writeSync(out, tail, offset, tail.length - offset);
      if (written <= 0) throw Object.assign(new Error('torn tail evidence short write'), { code: 'EIO' });
      offset += written;
    }
    fs.fsyncSync(out);
  } finally { fs.closeSync(out); }
  return evidence;
}
// 写入方在追加前用：半行存证据后把主文件截到最后一个完整行（这半行从没进过内存索引）。
function tornJsonlTail(fd, size) {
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
  const tail = Buffer.alloc(size - start);
  if (fs.readSync(fd, tail, 0, tail.length, start) !== tail.length) throw Error('JSONL tail changed');
  if (!isTornJsonlTail(tail)) return null;
  return { start, tail };
}
function repairTornJsonlTail(fd, filePath, log = () => {}) {
  const damaged = tornJsonlTail(fd, fs.fstatSync(fd).size);
  if (!damaged) return null;
  const { start, tail } = damaged;
  const evidence = saveTornTailEvidence(filePath, tail);
  fs.ftruncateSync(fd, start);
  fs.fsyncSync(fd);
  log(`[spool] ${require('node:path').basename(filePath)} 末尾有一段没写完的半行（${tail.length} 字节），原样存到 ${evidence}，主文件截到最后一个完整行后继续追加`);
  return { evidence, offset: start, bytes: tail.length };
}
module.exports = { jsonlAppendSeparator, isTornJsonlTail, saveTornTailEvidence, tornJsonlTail, repairTornJsonlTail };

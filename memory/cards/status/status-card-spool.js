// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { fsyncDirectory } = require('../../../core/durable/compile-journal-io.js');
const { fileLines } = require('../../../core/durable/file-lines.js');
const { screenStatusSignal } = require('./status-card-proposals');

// 聊天进程只做粗筛并追加到 spool，随后继续处理聊天。模型判读和写卡在独立状态进程执行。两个文件各有一个写者：
//   spool.jsonl        —— 聊天进程唯一写者（append-only）
//   status.json/log    —— status-worker 唯一写者
function appendStatusSpool(directory, { at, chatId, text, evidenceContext }) {
  try {
    const dir = path.resolve(directory);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const signal = screenStatusSignal(text);
    const entry = {
      at: at || new Date().toISOString(),
      chatId: chatId == null ? null : String(chatId),
      signal,
      // 非信号行只为静默计时服务，不存正文（省体积；正文在 transcript 里永远可溯）
      ...(signal ? { text: String(text), ...(evidenceContext ? { evidenceContext } : {}) } : {}),
    };
    const file = path.join(dir, 'spool.jsonl');
    const fd = fs.openSync(file, 'a+', 0o600);
    try {
      const size = fs.fstatSync(fd).size;
      const last = Buffer.alloc(1);
      if (size) fs.readSync(fd, last, 0, 1, size - 1);
      // Keep the preimage byte-for-byte. A separator salvages complete no-newline records
      // and isolates incomplete tails without pretending they are valid JSON.
      const bytes = Buffer.from(`${size && last[0] !== 10 ? '\n' : ''}${JSON.stringify(entry)}\n`, 'utf8');
      for (let written = 0; written < bytes.length;) {
        const count = fs.writeSync(fd, bytes, written, bytes.length - written);
        if (count <= 0) throw new Error('状态spool写入未前进');
        written += count;
      }
      if (signal) fs.fsyncSync(fd);
      if (size === 0) fsyncDirectory(dir);
    } finally { fs.closeSync(fd); }
    return true;
  } catch (_) { return false; /* spool 失败绝不影响对话 */ }
}

// 从 offset 起读 spool 新行；返回 {entries, nextOffset}（字节游标，worker 持久化）
function readStatusSpool(directory, offset = 0, withBoundaries = false) {
  const file = path.join(path.resolve(directory), 'spool.jsonl');
  if (!fs.existsSync(file)) return { entries: [], nextOffset: offset };
  const size = fs.statSync(file).size;
  if (size <= offset) return { entries: [], nextOffset: offset };
  const entries = [], starts = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let nextOffset = offset;
  const fd = fs.openSync(file, 'r');
  try {
    // 积压多大都只用固定的读缓冲。没写完的尾行留在游标后面。
    for (const { raw, offset: start, terminated } of fileLines(fd, size, offset, Buffer.allocUnsafe(64 * 1024))) {
      if (!terminated) break;
      nextOffset = start + raw.length + 1;
      try {
        const row = JSON.parse(decoder.decode(raw));
        if (row && typeof row === 'object' && !Array.isArray(row)) {
          entries.push(row); if (withBoundaries) starts.push(start);
        }
      } catch (_) { /* 保留坏行原字节，下一完整行边界仍取真实字节位置 */ }
    }
  } finally { fs.closeSync(fd); }
  return { entries, nextOffset, ...(withBoundaries ? { starts } : {}) };
}

module.exports = { appendStatusSpool, readStatusSpool };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');

// A record-separator byte is not valid unescaped JSON. appendFsynced adds it
// only after an unterminated final fragment, so readers can distinguish that
// known torn append from a newline-terminated corrupt record in the middle.
const TORN_TAIL_MARKER = '\x1e';

function sha256Json(value) {
  return crypto.createHash('sha256')
    .update(JSON.stringify(value), 'utf8')
    .digest('hex');
}

function ensurePrivateDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
}

function fsyncDirectory(directory) {
  let fd;
  try {
    fd = fs.openSync(directory, 'r');
    fs.fsyncSync(fd);
  } catch (error) {
    if (!['EINVAL', 'ENOTSUP', 'EBADF'].includes(error.code)) throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function atomicWriteJson(filePath, value) {
  ensurePrivateDirectory(path.dirname(filePath));
  const temporaryPath = `${filePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  const fd = fs.openSync(temporaryPath, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temporaryPath, filePath);
  fs.chmodSync(filePath, 0o600);
  fsyncDirectory(path.dirname(filePath));
}

function appendFsynced(filePath, value) {
  ensurePrivateDirectory(path.dirname(filePath));
  const fd = fs.openSync(filePath, 'a+', 0o600);
  let line = Buffer.from(`${JSON.stringify(value)}\n`, 'utf8');
  let bytesWritten = 0;
  try {
    // 上一次追加若在 ENOSPC/断电时只写进半行，新记录会接在
    // 半行后面一起变成坏行。先看末尾，缺换行就补一个，把残行隔离成独立的一行。
    const { size } = fs.fstatSync(fd);
    if (size > 0) {
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      if (last[0] !== 0x0a) {
        line = Buffer.concat([Buffer.from(`${TORN_TAIL_MARKER}\n`), line]);
      }
    }
    while (bytesWritten < line.length) {
      const written = fs.writeSync(
        fd,
        line,
        bytesWritten,
        line.length - bytesWritten,
        null,
      );
      if (written <= 0) throw new Error(`写入 ${path.basename(filePath)} 时没有取得进展`);
      bytesWritten += written;
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(filePath, 0o600);
  return bytesWritten;
}

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

// 最终未换行残尾属于未提交追加，可隔离。中间已有换行的坏记录位于提交区间，应失败关闭，避免静默漏记录。
const tornLineWarned = new Set();
function parseJournalLine(filePath, text, {
  allowTornTail = false,
  lineNumber = null,
  offset = null,
} = {}) {
  const markedTornTail = text.endsWith(TORN_TAIL_MARKER);
  // 标记写出后、换行写出前中断，下次追加会再补一个标记，所以连续的都去掉。
  const candidate = text.replace(/\x1e+$/u, '');
  try {
    return { ok: true, value: JSON.parse(candidate) };
  } catch (error) {
    if (allowTornTail || markedTornTail) {
      if (!tornLineWarned.has(filePath)) {
        tornLineWarned.add(filePath);
        console.error(`[semantic-memory] ${path.basename(filePath)} 有未提交的残尾，已隔离；后续完整记录仍可读取`);
      }
      return { ok: false };
    }
    const location = lineNumber !== null
      ? `line=${lineNumber}`
      : offset !== null ? `offset=${offset}` : 'committed-region';
    const corrupt = new SyntaxError(
      `semantic journal ${path.basename(filePath)} corrupt at ${location}`,
      { cause: error },
    );
    corrupt.code = 'SEMANTIC_JOURNAL_CORRUPT_LINE';
    throw corrupt;
  }
}

/**
 * Iterates a JSONL file a bounded chunk at a time. This intentionally avoids
 * readFileSync so a long-running sidecar never needs to hold the journal in RAM.
 */
function visitJsonl(filePath, visitor, { chunkSize = 64 * 1024 } = {}) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const buffer = Buffer.allocUnsafe(chunkSize);
  const decoder = new StringDecoder('utf8');
  let remainder = '';
  let lineNumber = 0;
  try {
    while (true) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      const text = remainder + decoder.write(buffer.subarray(0, bytesRead));
      const lines = text.split('\n');
      remainder = lines.pop() || '';
      for (const line of lines) {
        lineNumber += 1;
        if (!line.trim()) continue;
        const parsed = parseJournalLine(filePath, line, { lineNumber });
        if (parsed.ok) visitor(parsed.value);
      }
    }
    remainder += decoder.end();
    if (remainder.trim()) {
      const parsed = parseJournalLine(filePath, remainder, {
        allowTornTail: true,
        lineNumber: lineNumber + 1,
      });
      if (parsed.ok) visitor(parsed.value);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function visitJsonlWithOffsets(filePath, visitor, { chunkSize = 64 * 1024 } = {}) {
  let fd;
  try { fd = fs.openSync(filePath, 'r'); } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const buffer = Buffer.allocUnsafe(chunkSize);
  let pending = Buffer.alloc(0);
  let position = 0;
  let lineNumber = 0;
  try {
    while (true) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      const data = pending.length
        ? Buffer.concat([pending, buffer.subarray(0, bytesRead)])
        : buffer.subarray(0, bytesRead);
      const baseOffset = position - pending.length;
      let start = 0;
      while (true) {
        const end = data.indexOf(10, start);
        if (end < 0) break;
        const line = data.subarray(start, end);
        lineNumber += 1;
        if (line.length) {
          const parsed = parseJournalLine(filePath, line.toString('utf8'), {
            lineNumber,
            offset: baseOffset + start,
          });
          if (parsed.ok) visitor(parsed.value, baseOffset + start, line.length);
        }
        start = end + 1;
      }
      pending = Buffer.from(data.subarray(start));
      position += bytesRead;
    }
    if (pending.length) {
      const parsed = parseJournalLine(filePath, pending.toString('utf8'), {
        allowTornTail: true,
        lineNumber: lineNumber + 1,
        offset: position - pending.length,
      });
      if (parsed.ok) visitor(parsed.value, position - pending.length, pending.length);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function readLatestJsonl(filePath, idField) {
  const latest = new Map();
  visitJsonl(filePath, (entry) => {
    const id = String(entry?.[idField] || '');
    if (id) latest.set(id, entry);
  });
  return [...latest.values()];
}

function fileStatSignature(filePath) {
  try {
    const stat = fs.statSync(filePath, { bigint: true });
    return {
      exists: true,
      dev: String(stat.dev),
      ino: String(stat.ino),
      size: Number(stat.size),
      mtimeNs: String(stat.mtimeNs),
      ctimeNs: String(stat.ctimeNs),
    };
  } catch (error) {
    if (error.code === 'ENOENT') {
      return {
        exists: false,
        dev: null,
        ino: null,
        size: 0,
        mtimeNs: null,
        ctimeNs: null,
      };
    }
    throw error;
  }
}

function sameFileStat(left, right) {
  return Boolean(left && right)
    && left.exists === right.exists
    && left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs;
}

function jsonlHasId(filePath, idField, wantedId) {
  let found = false;
  visitJsonl(filePath, (entry) => {
    if (String(entry?.[idField] || '') === String(wantedId)) found = true;
  });
  return found;
}

module.exports = {
  appendFsynced,
  atomicWriteJson,
  ensurePrivateDirectory,
  fileStatSignature,
  fsyncDirectory,
  jsonlHasId,
  parseJournalLine,
  readJson,
  readLatestJsonl,
  sameFileStat,
  sha256Json,
  visitJsonl,
  visitJsonlWithOffsets,
};

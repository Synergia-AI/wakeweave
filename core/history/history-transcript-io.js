// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fileLines } = require('../durable/file-lines');
const { createHash } = require('node:crypto');

const TRANSCRIPT_INDEX_VERSION = 1;
const TRANSCRIPT_READ_CHUNK_BYTES = 64 * 1024;
const TRANSCRIPT_INDEX_ANCHOR_BYTES = 4096;
const TRANSCRIPT_INDEX_FLUSH_BYTES = 256 * 1024;
const TRANSCRIPT_INDEX_FLUSH_RECORDS = 64;

function fsyncDirectoryFor(filePath) {
  try {
    const fd = fs.openSync(path.dirname(filePath), 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch (_) { /* 某些平台不允许 fsync directory */ }
}

function readFirstCompleteJsonlRecord(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return { entry: null, empty: true, incomplete: false };
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.size) return { entry: null, empty: true, incomplete: false };
    for (const { raw, terminated } of fileLines(fd, stat.size)) {
      if (!terminated) break;
      const line = raw.toString('utf8').trim();
      if (!line) continue;
      try {
        return { entry: JSON.parse(line), empty: false, incomplete: false };
      } catch (error) {
        return { entry: null, empty: false, incomplete: false, parseError: error };
      }
    }
    return { entry: null, empty: false, incomplete: true };
  } finally {
    fs.closeSync(fd);
  }
}

function readFileRange(filePath, offset, length) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    let total = 0;
    while (total < length) {
      const bytesRead = fs.readSync(fd, buffer, total, length - total, offset + total);
      if (!bytesRead) break;
      total += bytesRead;
    }
    return buffer.subarray(0, total);
  } finally {
    fs.closeSync(fd);
  }
}

function transcriptHashState(filePath, byteLength) {
  const hash = createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const bounded = byteLength ?? stat.size;
    if (stat.size < bounded) throw new Error('transcript prefix ended unexpectedly');
    const buffer = Buffer.allocUnsafe(Math.min(TRANSCRIPT_READ_CHUNK_BYTES, bounded));
    let offset = 0;
    while (offset < bounded) {
      const wanted = Math.min(buffer.length, bounded - offset);
      const bytesRead = fs.readSync(fd, buffer, 0, wanted, offset);
      if (!bytesRead) throw new Error('transcript prefix ended unexpectedly');
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    return { bytes: offset, hash };
  } finally {
    fs.closeSync(fd);
  }
}

function sha256FilePrefix(filePath, byteLength) {
  const bounded = Math.max(0, Math.trunc(Number(byteLength) || 0));
  return bounded ? transcriptHashState(filePath, bounded).hash.digest('hex') : createHash('sha256').digest('hex');
}

function transcriptAnchor(filePath, processedBytes) {
  const bounded = Math.max(0, Math.trunc(Number(processedBytes) || 0));
  const headLength = Math.min(TRANSCRIPT_INDEX_ANCHOR_BYTES, bounded);
  const tailLength = Math.min(TRANSCRIPT_INDEX_ANCHOR_BYTES, bounded);
  const head = headLength ? readFileRange(filePath, 0, headLength) : Buffer.alloc(0);
  const tail = tailLength
    ? readFileRange(filePath, bounded - tailLength, tailLength)
    : Buffer.alloc(0);
  return {
    headSha256: createHash('sha256').update(head).digest('hex'),
    tailSha256: createHash('sha256').update(tail).digest('hex'),
  };
}

function causalCheckpointDigest(checkpoint) {
  const canonical = {
    version: checkpoint?.version,
    source: checkpoint?.source,
    causalLocators: checkpoint?.causalLocators,
    committedKeys: checkpoint?.committedKeys,
    memorySourceIds: checkpoint?.memorySourceIds,
  };
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

function writeJsonAtomic(filePath, value, { directoryMode = 0o700, fileMode = 0o600 } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: directoryMode });
  fs.chmodSync(path.dirname(filePath), directoryMode);
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value), { encoding: 'utf8', mode: fileMode });
    fs.chmodSync(tmp, fileMode);
    const fd = fs.openSync(tmp, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, filePath);
    fs.chmodSync(filePath, fileMode);
    fsyncDirectoryFor(filePath);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw error;
  }
}

module.exports = {
  TRANSCRIPT_INDEX_VERSION,
  TRANSCRIPT_READ_CHUNK_BYTES,
  TRANSCRIPT_INDEX_FLUSH_BYTES,
  TRANSCRIPT_INDEX_FLUSH_RECORDS,
  fsyncDirectoryFor,
  readFirstCompleteJsonlRecord,
  readFileRange,
  sha256FilePrefix,
  transcriptHashState,
  transcriptAnchor,
  causalCheckpointDigest,
  writeJsonAtomic,
};

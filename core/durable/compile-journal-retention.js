// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { lineBuffer, archiveDirectoryFor } = require('./compile-journal-state');
const { sha256, ensurePrivateDirectory, writeAllSync, fsyncDirectory } = require('./compile-journal-io');

const DEFAULT_MAX_RECORDS = 50;

const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

function normalizeLimits({
  maxRecords = DEFAULT_MAX_RECORDS,
  maxBytes = DEFAULT_MAX_BYTES,
  retainRecords = null,
  retainBytes = null,
} = {}) {
  const normalizedMaxRecords = Math.max(
    1,
    Math.floor(Number(maxRecords) || DEFAULT_MAX_RECORDS),
  );
  const normalizedMaxBytes = Math.max(
    1024,
    Math.floor(Number(maxBytes) || DEFAULT_MAX_BYTES),
  );
  // 高低水位避免 active=50 时每追加一条就制造一个单行 archive shard。
  // 默认触顶后收回到一半；active 始终不超过 max，archive 仍逐字节无损。
  const normalizedRetainRecords = Math.min(
    normalizedMaxRecords,
    Math.max(
      1,
      Math.floor(Number(retainRecords) || Math.ceil(normalizedMaxRecords / 2)),
    ),
  );
  const normalizedRetainBytes = Math.min(
    normalizedMaxBytes,
    Math.max(
      1,
      Math.floor(Number(retainBytes) || Math.ceil(normalizedMaxBytes / 2)),
    ),
  );
  return {
    maxRecords: normalizedMaxRecords,
    maxBytes: normalizedMaxBytes,
    retainRecords: normalizedRetainRecords,
    retainBytes: normalizedRetainBytes,
  };
}

function compactTimestamp(line, fallback) {
  try {
    const value = JSON.parse(line.toString('utf8'))?.compiledAt;
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) {
      return date.toISOString().replace(/[-:.]/g, '');
    }
  } catch (_) {}
  return fallback;
}

function ensureArchiveSegment(filePath, archivedLines, transaction) {
  const content = lineBuffer(archivedLines);
  const digest = sha256(content);
  const archiveDirectory = archiveDirectoryFor(filePath);
  ensurePrivateDirectory(archiveDirectory);
  const firstAt = compactTimestamp(archivedLines[0], 'unknown-first');
  const lastAt = compactTimestamp(archivedLines.at(-1), 'unknown-last');
  const archivePath = path.join(
    archiveDirectory,
    `${transaction.order}--${firstAt}--${lastAt}--${transaction.id.slice(0, 20)}.jsonl`,
  );
  if (fs.existsSync(archivePath)) {
    const existing = fs.readFileSync(archivePath);
    if (existing.length !== content.length || sha256(existing) !== digest) {
      const error = new Error(`compile manifest archive digest 冲突：${archivePath}`);
      error.code = 'COMPILE_MANIFEST_ARCHIVE_CONFLICT';
      throw error;
    }
    return { archivePath, digest, bytes: content.length, existed: true };
  }
  const temporary = `${archivePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    writeAllSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temporary, archivePath);
  fs.chmodSync(archivePath, 0o600);
  fsyncDirectory(archiveDirectory);
  try { compressOldArchives(archiveDirectory); } catch (_) { /* 压缩失败不影响归档本身 */ }
  return { archivePath, digest, bytes: content.length, existed: false };
}

// 归档只滚动会持续累积旧分片，最终挤占工作盘。因此按保留期清理归档分片。
// 不删原档：一天以前的归档片 gzip 后留着（清单 JSONL 约压到十分之一），每次最多压 20 片，不拖慢主路径。
const ARCHIVE_COMPRESS_AFTER_MS = 24 * 60 * 60 * 1000;

function compressOldArchives(archiveDirectory, { olderThanMs = ARCHIVE_COMPRESS_AFTER_MS, limit = 20, now = Date.now() } = {}) {
  const zlib = require('node:zlib');
  const candidates = fs.readdirSync(archiveDirectory)
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => path.join(archiveDirectory, name))
    .filter((file) => { try { return now - fs.statSync(file).mtimeMs > olderThanMs; } catch (_) { return false; } })
    .sort()
    .slice(0, limit);
  const done = [];
  for (const file of candidates) {
    const target = `${file}.gz`;
    const original = fs.readFileSync(file);
    if (fs.existsSync(target)) {
      // An interrupted run may leave both files; existence alone is not proof.
      const restored = zlib.gunzipSync(fs.readFileSync(target), { maxOutputLength: original.length + 1 });
      if (!restored.equals(original)) throw new Error('compile_manifest_archive_content_mismatch');
      const fd = fs.openSync(target, 'r');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } else {
      const temporary = `${target}.tmp-${process.pid}-${crypto.randomUUID()}`;
      const packed = zlib.gzipSync(original, { level: 6 });
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try { writeAllSync(fd, packed); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(temporary, target);
    }
    // Commit the replacement name before removing the original, including retries.
    fsyncDirectory(archiveDirectory);
    fs.unlinkSync(file);
    fsyncDirectory(archiveDirectory);
    done.push(file);
  }
  return done;
}

function splitForRetention(lines, limits) {
  let retainedBytes = 0;
  let retainedCount = 0;
  let firstRetained = lines.length;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const bytes = lines[index].length + 1;
    const wouldExceedCount = retainedCount >= limits.retainRecords;
    const wouldExceedBytes = retainedCount > 0 && retainedBytes + bytes > limits.retainBytes;
    if (wouldExceedCount || wouldExceedBytes) break;
    retainedBytes += bytes;
    retainedCount += 1;
    firstRetained = index;
  }
  return {
    archived: lines.slice(0, firstRetained),
    retained: lines.slice(firstRetained),
  };
}

module.exports = { DEFAULT_MAX_RECORDS, DEFAULT_MAX_BYTES, normalizeLimits, ensureArchiveSegment,
  compressOldArchives, splitForRetention };

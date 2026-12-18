// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { normalizeLimits, splitForRetention,
  ensureArchiveSegment, DEFAULT_MAX_BYTES, DEFAULT_MAX_RECORDS,
  compressOldArchives } = require('./compile-journal-retention');
const { scanActive, persistState, lineBuffer, activeState,
  archiveDirectoryFor, stateFileFor } = require('./compile-journal-state');
const { sha256, atomicWritePrivate, appendPrivate } = require('./compile-journal-io');
const { withJournalLock } = require('./compile-journal-lock');

function compactUnlocked(filePath, options = {}) {
  const limits = normalizeLimits(options);
  const scanned = scanActive(filePath);
  if (
    scanned.activeRecords <= limits.maxRecords
    && scanned.activeBytes <= limits.maxBytes
  ) {
    persistState(filePath, scanned, limits);
    return {
      compacted: false,
      activeRecords: scanned.activeRecords,
      activeBytes: scanned.activeBytes,
      archivedRecords: 0,
      archivePath: null,
    };
  }
  const { archived, retained } = splitForRetention(scanned.lines, limits);
  if (!archived.length) {
    persistState(filePath, scanned, limits);
    return {
      compacted: false,
      activeRecords: scanned.activeRecords,
      activeBytes: scanned.activeBytes,
      archivedRecords: 0,
      archivePath: null,
      oversizedLatestRecord: true,
    };
  }
  const stat = fs.statSync(filePath, { bigint: true });
  const transaction = {
    id: sha256([
      String(stat.dev),
      String(stat.ino),
      String(scanned.activeBytes),
      sha256(scanned.raw),
      String(archived.length),
      String(retained.length),
    ].join(':')),
    // mtimeNs keeps immutable shards in original rotation order without a
    // mutable central index. A retry after archive fsync sees the same active
    // inode/mtime and therefore resolves to the same shard.
    order: String(stat.mtimeNs).padStart(20, '0'),
  };
  const archive = ensureArchiveSegment(filePath, archived, transaction);
  if (typeof options.afterArchiveCommitted === 'function') {
    options.afterArchiveCommitted({ ...archive, archivedRecords: archived.length });
  }
  const retainedContent = lineBuffer(retained);
  atomicWritePrivate(filePath, retainedContent);
  if (typeof options.afterActiveReplaced === 'function') {
    options.afterActiveReplaced({ ...archive, archivedRecords: archived.length });
  }
  const active = scanActive(filePath);
  persistState(filePath, active, limits);
  return {
    compacted: true,
    activeRecords: active.activeRecords,
    activeBytes: active.activeBytes,
    archivedRecords: archived.length,
    archivedBytes: archive.bytes,
    archivePath: archive.archivePath,
    archiveExisted: archive.existed,
  };
}

function compactBoundedJsonl(filePath, options = {}) {
  const resolved = path.resolve(filePath);
  return withJournalLock(resolved, () => compactUnlocked(resolved, options), options);
}

function appendBoundedJsonl(filePath, value, options = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('compile manifest entry 必须是 object');
  }
  const resolved = path.resolve(filePath);
  const limits = normalizeLimits(options);
  return withJournalLock(resolved, () => {
    let state = activeState(resolved);
    if (state.activeBytes > 0) {
      const fd = fs.openSync(resolved, 'r');
      let lastByte;
      try {
        const buffer = Buffer.allocUnsafe(1);
        fs.readSync(fd, buffer, 0, 1, state.activeBytes - 1);
        lastByte = buffer[0];
      } finally {
        fs.closeSync(fd);
      }
      if (lastByte !== 0x0a) appendPrivate(resolved, '\n');
    }
    const serialized = `${JSON.stringify(value)}\n`;
    appendPrivate(resolved, serialized);
    const stat = fs.statSync(resolved);
    state = {
      schemaVersion: 1,
      activeBytes: stat.size,
      activeRecords: Number(state.activeRecords || 0) + 1,
      activeDevice: stat.dev,
      activeInode: stat.ino,
      tailSha256: sha256(Buffer.from(serialized.slice(0, -1), 'utf8')),
    };
    if (state.activeRecords > limits.maxRecords || state.activeBytes > limits.maxBytes) {
      return { appended: true, ...compactUnlocked(resolved, options) };
    }
    persistState(resolved, state, limits);
    return {
      appended: true,
      compacted: false,
      activeRecords: state.activeRecords,
      activeBytes: state.activeBytes,
      archivedRecords: 0,
      archivePath: null,
    };
  }, options);
}

function inspectBoundedJsonl(filePath) {
  const resolved = path.resolve(filePath);
  const active = scanActive(resolved);
  const archiveDirectory = archiveDirectoryFor(resolved);
  const archiveFiles = fs.existsSync(archiveDirectory)
    ? fs.readdirSync(archiveDirectory)
      .filter((name) => name.endsWith('.jsonl') || name.endsWith('.jsonl.gz'))
      .sort()
      .map((name) => path.join(archiveDirectory, name))
    : [];
  return {
    filePath: resolved,
    activeRecords: active.activeRecords,
    activeBytes: active.activeBytes,
    archiveDirectory,
    archiveFiles,
    archivedBytes: archiveFiles.reduce((sum, item) => sum + fs.statSync(item).size, 0),
  };
}


module.exports = {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_RECORDS,
  appendBoundedJsonl,
  archiveDirectoryFor,
  compactBoundedJsonl,
  compressOldArchives,
  inspectBoundedJsonl,
  stateFileFor,
};

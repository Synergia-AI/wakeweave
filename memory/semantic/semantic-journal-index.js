// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const {
  appendFsynced,
  fileStatSignature,
  readJson,
  sameFileStat,
  visitJsonl,
  visitJsonlWithOffsets,
} = require('./semantic-journal-io.js');

// Process-local indexes. The journal is authoritative after replacement, truncation or torn appends.
class SemanticJournalIndex {
  constructor({ projectionPath, testHooks }) {
    this.projectionPath = projectionPath;
    this.testHooks = testHooks;
    this._cacheRevision = 0;
    this._journalIndexes = new Map();
    this._projectionIdsCache = null;
    this._jsonSnapshots = new Map();
  }

  indexedFiles() { return new Set(this._journalIndexes.keys()); }

  projectionLocations() {
    const index = this.projectionIds();
    if (index.locations) return index;
    this._projectionIdsCache = null;
    return this.projectionIds();
  }
  _nextCacheRevision() {
    this._cacheRevision += 1;
    return this._cacheRevision;
  }

  stableJsonSnapshot(filePath, fallback) {
    const current = fileStatSignature(filePath);
    const cached = this._jsonSnapshots.get(filePath);
    if (cached && sameFileStat(cached.signature, current)) return cached;
    const reason = cached ? 'external-change' : 'cold-start';
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const before = fileStatSignature(filePath);
      const value = readJson(filePath, fallback);
      const after = fileStatSignature(filePath);
      if (!sameFileStat(before, after)) continue;
      const snapshot = {
        value,
        signature: after,
        revision: this._nextCacheRevision(),
      };
      this._jsonSnapshots.set(filePath, snapshot);
      if (typeof this.testHooks?.onJsonSnapshotReload === 'function') {
        this.testHooks.onJsonSnapshotReload({ filePath, reason, attempt });
      }
      return snapshot;
    }
    const error = new Error(
      `${path.basename(filePath)} 在读取期间持续变化，拒绝使用可能撕裂的快照`,
    );
    error.code = 'SEMANTIC_MEMORY_SNAPSHOT_RACE';
    throw error;
  }

  index(filePath, idField) {
    const current = fileStatSignature(filePath);
    const cached = this._journalIndexes.get(filePath);
    if (cached) {
      if (cached.idField !== idField) {
        throw new Error(`${path.basename(filePath)} index idField 不一致`);
      }
      if (sameFileStat(cached.signature, current)) return cached;
    }
    const reason = cached ? 'external-change' : 'cold-start';
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const before = fileStatSignature(filePath);
      const latest = new Map();
      const ids = new Set();
      const revisionKeys = new Set();
      visitJsonl(filePath, (entry) => {
        const id = String(entry?.[idField] || '');
        if (!id) return;
        ids.add(id);
        latest.set(id, entry);
        const transactionId = String(entry?.transactionId || '');
        if (transactionId) revisionKeys.add(`${id}\0${transactionId}`);
      });
      const after = fileStatSignature(filePath);
      if (!sameFileStat(before, after)) continue;
      const index = {
        idField,
        latest,
        ids,
        revisionKeys,
        signature: after,
        revision: this._nextCacheRevision(),
      };
      this._journalIndexes.set(filePath, index);
      if (typeof this.testHooks?.onJournalFullScan === 'function') {
        this.testHooks.onJournalFullScan({
          filePath,
          reason,
          attempt,
          bytes: after.size,
          records: latest.size,
        });
      }
      return index;
    }
    const error = new Error(
      `${path.basename(filePath)} 在读取期间持续变化，拒绝使用可能撕裂的索引`,
    );
    error.code = 'SEMANTIC_MEMORY_JOURNAL_RACE';
    throw error;
  }

  // 已有新鲜缓存就直接用（不多读一遍）；没有就流式逐行读，
  // 只留 wantedIds/predicate 命中的最新版本（不给就全留），读完不进 _journalIndexes。
  // 撕裂检测与 _journalIndex 相同：读前读后 stat 不一致就重读，三次仍变就拒绝。
  latestUncached(filePath, idField, wantedIds = null, predicate = null) {
    const keep = (id, entry) => (!wantedIds || wantedIds.has(id)) && (!predicate || predicate(entry));
    const cached = this._journalIndexes.get(filePath);
    if (cached && cached.idField === idField
      && sameFileStat(cached.signature, fileStatSignature(filePath))) {
      const latest = new Map();
      for (const [id, entry] of cached.latest) if (keep(id, entry)) latest.set(id, entry);
      return { latest };
    }
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const before = fileStatSignature(filePath);
      const latest = new Map();
      visitJsonl(filePath, (entry) => {
        const id = String(entry?.[idField] || '');
        if (!id) return;
        if (keep(id, entry)) latest.set(id, entry);
        else if (predicate && latest.has(id)) latest.delete(id);
      });
      const after = fileStatSignature(filePath);
      if (!sameFileStat(before, after)) continue;
      return { latest };
    }
    const error = new Error(
      `${path.basename(filePath)} 在读取期间持续变化，拒绝使用可能撕裂的索引`,
    );
    error.code = 'SEMANTIC_MEMORY_JOURNAL_RACE';
    throw error;
  }

  projectionIds() {
    const filePath = this.projectionPath;
    const signature = fileStatSignature(filePath);
    if (this._projectionIdsCache && sameFileStat(this._projectionIdsCache.signature, signature)) {
      return this._projectionIdsCache;
    }
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const before = fileStatSignature(filePath);
      const locations = new Map();
      visitJsonlWithOffsets(filePath, (record, offset, length) => {
        if (record?.projectionId) locations.set(String(record.projectionId), {
          offset, length,
          projectionType: String(record.projectionType || ''),
          periodKey: String(record.period?.key || ''),
        });
      });
      const after = fileStatSignature(filePath);
      if (!sameFileStat(before, after)) continue;
      this._projectionIdsCache = { ids: new Set(locations.keys()), locations, signature: after };
      if (typeof this.testHooks?.onProjectionLocationsScan === 'function') {
        this.testHooks.onProjectionLocationsScan({ filePath, bytes: after.size, records: locations.size });
      }
      return this._projectionIdsCache;
    }
    const error = new Error('projections.jsonl 在读取期间持续变化');
    error.code = 'SEMANTIC_MEMORY_JOURNAL_RACE';
    throw error;
  }

  finishAppend(filePath, index, records, bytesWritten) {
    if (!records.length) return index;
    const after = fileStatSignature(filePath);
    const before = index.signature;
    const expectedSize = Number(before?.size || 0) + Number(bytesWritten || 0);
    const identityPreserved = before.exists
      ? after.exists && before.dev === after.dev && before.ino === after.ino
      : after.exists;
    if (!identityPreserved || after.size !== expectedSize) {
      // A non-cooperating writer, replacement, or truncation raced our append.
      // Never bless a partial in-memory view with the new on-disk stat: force a
      // complete authoritative rebuild (or fail on malformed/partial JSONL).
      this._journalIndexes.delete(filePath);
      return this.index(filePath, index.idField);
    }
    for (const record of records) {
      const id = String(record?.[index.idField] || '');
      index.ids.add(id);
      index.latest.set(id, record);
      const transactionId = String(record?.transactionId || '');
      if (transactionId) index.revisionKeys.add(`${id}\0${transactionId}`);
    }
    index.signature = after;
    index.revision = this._nextCacheRevision();
    return index;
  }

  latestRecords(filePath, idField) {
    return [...this.index(filePath, idField).latest.values()];
  }


  readProjectionAt(location, signature) {
    const buffer = Buffer.alloc(location.length);
    const fd = fs.openSync(this.projectionPath, 'r');
    let read = 0;
    try {
      while (read < buffer.length) {
        const count = fs.readSync(fd, buffer, read, buffer.length - read, location.offset + read);
        if (!count) break;
        read += count;
      }
    } finally {
      fs.closeSync(fd);
    }
    if (read !== buffer.length || !sameFileStat(signature, fileStatSignature(this.projectionPath))) {
      this._projectionIdsCache = null;
      const error = new Error('projections.jsonl 在读取期间持续变化');
      error.code = 'SEMANTIC_MEMORY_JOURNAL_RACE';
      throw error;
    }
    return JSON.parse(buffer.toString('utf8'));
  }


  appendUniqueProjections(records, invalidateResolved) {
    const index = this.projectionIds();
    const before = index.signature;
    const plannedIds = new Set();
    const appendedLocations = [];
    let cursorOffset = Number(before?.size || 0);
    let bytesWritten = 0;
    for (const record of records) {
      const id = String(record.projectionId);
      if (index.ids.has(id) || plannedIds.has(id)) continue;
      const recordBytes = Buffer.byteLength(JSON.stringify(record), 'utf8');
      const written = appendFsynced(this.projectionPath, record);
      // appendFsynced 若遇无换行残尾会在前补 '\x1e\n'，末位总有一个 '\n'；据此精确算出本行字节区间。
      const lineOffset = cursorOffset + written - recordBytes - 1;
      cursorOffset += written;
      bytesWritten += written;
      plannedIds.add(id);
      appendedLocations.push([id, {
        offset: lineOffset,
        length: recordBytes,
        projectionType: String(record.projectionType || ''),
        periodKey: String(record.period?.key || ''),
      }]);
    }
    if (!plannedIds.size) return 0;
    const after = fileStatSignature(this.projectionPath);
    const identityPreserved = before.exists
      ? after.exists && before.dev === after.dev && before.ino === after.ino
      : after.exists;
    this._journalIndexes.delete(this.projectionPath);
    invalidateResolved();
    if (!identityPreserved || after.size !== before.size + bytesWritten) {
      this._projectionIdsCache = null;
      this.projectionIds();
    } else {
      for (const [id, location] of appendedLocations) {
        index.ids.add(id);
        if (index.locations) index.locations.set(id, location);
      }
      index.signature = after;
    }
    return plannedIds.size;
  }

}

module.exports = {
  SemanticJournalIndex,
};

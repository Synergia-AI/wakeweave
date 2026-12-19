// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  appendFsynced,
  atomicWriteJson,
  ensurePrivateDirectory,
  jsonlHasId,
  readJson,
  readLatestJsonl,
  sha256Json,
  visitJsonl,
} = require('./semantic-journal-io.js');
const {
  LOCK_TIMEOUT_MS,
  withStoreLock,
} = require('./semantic-store-lock.js');
const { resolveSemanticState } = require('./semantic-state-resolution.js');
const { SemanticJournalIndex } = require('./semantic-journal-index.js');
const { SemanticResolvedView } = require('./semantic-resolved-view.js');
const { SemanticProjectionReader } = require('./semantic-projection-reader.js');
const {
  SemanticPacketReviews,
  applyPacketReviews,
} = require('./semantic-packet-reviews.js');
const STORE_VERSION = 1;
const DEFAULT_CURSOR = Object.freeze({
  schemaVersion: STORE_VERSION,
  source: null,
  ingestionCursor: null,
  packetId: null,
  transactionId: null,
  committedAt: null,
});

class SemanticMemoryStore {
  constructor({
    directory,
    mode = 'shadow',
    storeType = 'tether-semantic-memory',
    humanResolutionLabel = 'human_resolution',
    clock = () => new Date().toISOString(),
    log = console.log,
    testHooks = null,
    lockTimeoutMs = LOCK_TIMEOUT_MS,
  } = {}) {
    if (!directory) throw new Error('SemanticMemoryStore 缺少 directory');
    this.directory = path.resolve(directory);
    this.mode = String(mode || 'shadow');
    this.storeType = String(storeType || 'tether-semantic-memory');
    this.humanResolutionLabel = String(humanResolutionLabel || 'human_resolution');
    this.clock = clock;
    this.log = log;
    this.testHooks = testHooks;
    this.lockTimeoutMs = Math.max(1, Number(lockTimeoutMs) || LOCK_TIMEOUT_MS);
    this.paths = {
      manifest: path.join(this.directory, 'manifest.json'),
      cursor: path.join(this.directory, 'cursor.json'),
      entities: path.join(this.directory, 'entities.json'),
      claims: path.join(this.directory, 'claims.jsonl'),
      events: path.join(this.directory, 'events.jsonl'),
      packets: path.join(this.directory, 'packets.jsonl'),
      packetReviews: path.join(this.directory, 'packet-reviews.jsonl'),
      projections: path.join(this.directory, 'projections.jsonl'),
      patches: path.join(this.directory, 'patches.jsonl'),
      failures: path.join(this.directory, 'failures.jsonl'),
      lock: path.join(this.directory, '.store.lock'),
    };
    this.journals = new SemanticJournalIndex({ projectionPath: this.paths.projections, testHooks });
    // Readers cannot append to the journal or replace an index. Keeping index() late-bound
    // also lets diagnostics detect an accidental full journal scan at the facade boundary.
    const journals = {
      index: (file, key) => this._journalIndex(file, key),
      stableJsonSnapshot: (file, fallback) => this.journals.stableJsonSnapshot(file, fallback),
      latestUncached: (file, key, ids) => this.journals.latestUncached(file, key, ids),
      latestRecords: (file, key) => this.journals.latestRecords(file, key),
      projectionLocations: () => this.journals.projectionLocations(),
      readProjectionAt: (location, signature) => this.journals.readProjectionAt(location, signature),
    };
    const readPorts = { paths: this.paths, journals, entitiesSnapshot: () => this.entities() };
    this.resolved = new SemanticResolvedView({ ...readPorts, storeVersion: STORE_VERSION, testHooks });
    this.projectionReader = new SemanticProjectionReader(readPorts);
    this.packetView = new SemanticPacketReviews({
      paths: this.paths, journals, humanResolutionLabel: this.humanResolutionLabel, testHooks,
    });
  }

  initialize({ entities = [] } = {}) {
    ensurePrivateDirectory(this.directory);
    const existingManifest = readJson(this.paths.manifest, null);
    if (!existingManifest) {
      atomicWriteJson(this.paths.manifest, {
        schemaVersion: STORE_VERSION,
        storeType: this.storeType,
        mode: this.mode,
        createdAt: this.clock(),
        updatedAt: this.clock(),
        lastCommittedTransactionId: null,
        lastCommittedPacketId: null,
        recordCounts: {
          claims: 0,
          events: 0,
          packets: 0,
          packetReviews: 0,
          projections: 0,
          patches: 0,
          failures: 0,
        },
      });
    } else if (existingManifest.schemaVersion !== STORE_VERSION) {
      throw new Error(`semantic memory store schema 不兼容：${existingManifest.schemaVersion}`);
    } else if (String(existingManifest.mode || '') !== this.mode) {
      atomicWriteJson(this.paths.manifest, {
        ...existingManifest,
        mode: this.mode,
        updatedAt: this.clock(),
      });
    }
    if (!fs.existsSync(this.paths.cursor)) {
      atomicWriteJson(this.paths.cursor, { ...DEFAULT_CURSOR });
    }
    if (!fs.existsSync(this.paths.entities)) {
      atomicWriteJson(this.paths.entities, {
        schemaVersion: STORE_VERSION,
        entities,
        updatedAt: this.clock(),
      });
    }
    return this.snapshot();
  }

  manifest() {
    return readJson(this.paths.manifest, null);
  }

  cursor() {
    return readJson(this.paths.cursor, { ...DEFAULT_CURSOR });
  }

  entities() {
    return this.journals.stableJsonSnapshot(
      this.paths.entities,
      { schemaVersion: STORE_VERSION, entities: [] },
    ).value;
  }

  snapshot() {
    return {
      manifest: this.manifest(),
      cursor: this.cursor(),
      entities: this.entities(),
    };
  }

  // Existing diagnostics can ask which journals are resident without editing index state.
  get _journalIndexes() { return this.journals.indexedFiles(); }
  _journalIndex(filePath, idField) { return this.journals.index(filePath, idField); }

  withLock(operation) {
    return withStoreLock({
      directory: this.directory, lockPath: this.paths.lock,
      timeoutMs: this.lockTimeoutMs, clock: () => this.clock(),
    }, operation);
  }

  isTransactionCommitted(transactionId) {
    return String(this.cursor().transactionId || '') === String(transactionId || '');
  }

  _appendUnique(filePath, idField, records) {
    const candidates = records || [];
    if (candidates.length === 0) return 0;
    const wantedIds = new Set(candidates.map((record) => String(record?.[idField] || '')));
    if (wantedIds.has('')) {
      throw new Error(`${path.basename(filePath)} record 缺少 ${idField}`);
    }
    if (filePath === this.paths.projections) {
      return this.journals.appendUniqueProjections(candidates, () => this.resolved.invalidateResolvedState());
    }
    const index = this._journalIndex(filePath, idField);
    const semanticType = this.resolved.journalType(filePath);
    const incrementalCache = semanticType ? this.resolved.current() : null;
    const plannedIds = new Set();
    const appendedRecords = [];
    let bytesWritten = 0;
    for (const record of candidates) {
      const id = String(record?.[idField] || '');
      if (index.ids.has(id) || plannedIds.has(id)) continue;
      bytesWritten += appendFsynced(filePath, record);
      plannedIds.add(id);
      appendedRecords.push(record);
    }
    const finishedIndex = this.journals.finishAppend(
      filePath,
      index,
      appendedRecords,
      bytesWritten,
    );
    if (semanticType && appendedRecords.length) {
      this.resolved.afterAppend(
        incrementalCache, finishedIndex === index, semanticType, appendedRecords, finishedIndex.revision,
      );
    }
    return appendedRecords.length;
  }

  _appendRevisions(filePath, idField, records) {
    const candidates = records || [];
    if (candidates.length === 0) return 0;
    const index = this._journalIndex(filePath, idField);
    const plannedRevisions = new Set();
    const appendedRecords = [];
    let bytesWritten = 0;
    for (const record of candidates) {
      const id = String(record?.[idField] || '');
      const transactionId = String(record?.transactionId || '');
      if (!id || !transactionId) {
        throw new Error(`${path.basename(filePath)} revision 缺少 ${idField}/transactionId`);
      }
      const revisionKey = `${id}\0${transactionId}`;
      if (index.revisionKeys.has(revisionKey) || plannedRevisions.has(revisionKey)) continue;
      bytesWritten += appendFsynced(filePath, record);
      plannedRevisions.add(revisionKey);
      appendedRecords.push(record);
    }
    this.journals.finishAppend(filePath, index, appendedRecords, bytesWritten);
    if (this.resolved.journalType(filePath) && appendedRecords.length) {
      // Revisions can change effective records and cascade into arbitrary older
      // events/projections, so only the full resolver may accept them.
      this.resolved.invalidate();
    }
    return appendedRecords.length;
  }

  /**
   * Commit order is deliberate:
   *   journals fsync -> manifest atomic rename -> cursor atomic rename.
   * If the process dies before cursor, replay scans stable record ids and only
   * appends missing records. The cursor therefore never points beyond durable
   * claim/event data.
   */
  commitPacket({
    transactionId,
    packetId,
    source,
    ingestionCursor,
    claims = [],
    events = [],
    failures = [],
    packetManifest = null,
    reviewRecord = null,
  }) {
    if (!transactionId || !packetId) {
      throw new Error('commitPacket 缺少 transactionId 或 packetId');
    }
    return this.withLock(() => {
      const cursorBefore = this.cursor();
      if (this.isTransactionCommitted(transactionId)) {
        return {
          replayed: true,
          cursor: cursorBefore,
          appended: { packets: 0, packetReviews: 0, claims: 0, events: 0, failures: 0 },
        };
      }
      const committedAt = this.clock();
      const decorate = (records) => (records || []).map((record) => ({
        ...record,
        transactionId,
        packetId,
        committedAt,
      }));
      const isReview = Boolean(reviewRecord);
      const appended = {
        packets: packetManifest
          ? this._appendUnique(this.paths.packets, 'packetId', decorate([packetManifest]))
          : 0,
        packetReviews: reviewRecord
          ? this._appendUnique(
              this.paths.packetReviews,
              'reviewId',
              decorate([reviewRecord]),
            )
          : 0,
        claims: isReview
          ? this._appendRevisions(this.paths.claims, 'claimId', decorate(claims))
          : this._appendUnique(this.paths.claims, 'claimId', decorate(claims)),
        events: isReview
          ? this._appendRevisions(this.paths.events, 'eventId', decorate(events))
          : this._appendUnique(this.paths.events, 'eventId', decorate(events)),
        failures: this._appendUnique(this.paths.failures, 'failureId', decorate(failures)),
      };
      const manifestBefore = this.manifest();
      const nextCounts = { ...(manifestBefore?.recordCounts || {}) };
      for (const [key, count] of Object.entries(appended)) {
        nextCounts[key] = Number(nextCounts[key] || 0) + count;
      }
      atomicWriteJson(this.paths.manifest, {
        ...manifestBefore,
        schemaVersion: STORE_VERSION,
        storeType: this.storeType,
        mode: this.mode,
        updatedAt: committedAt,
        lastCommittedTransactionId: transactionId,
        lastCommittedPacketId: packetId,
        recordCounts: nextCounts,
      });
      if (typeof this.testHooks?.beforeCursorCommit === 'function') {
        this.testHooks.beforeCursorCommit({
          transactionId,
          packetId,
          appended,
        });
      }
      const cursor = {
        schemaVersion: STORE_VERSION,
        source: source || null,
        ingestionCursor: ingestionCursor ?? null,
        packetId,
        transactionId,
        committedAt,
      };
      atomicWriteJson(this.paths.cursor, cursor);
      return { replayed: false, cursor, appended };
    });
  }

  recordFailure(failure) {
    const failureId = String(failure?.failureId || '');
    if (!failureId) throw new Error('recordFailure 缺少 failureId');
    return this.withLock(() => {
      const appended = this._appendUnique(
        this.paths.failures,
        'failureId',
        [{ ...failure, committedAt: this.clock() }],
      );
      if (appended) {
        const manifest = this.manifest();
        atomicWriteJson(this.paths.manifest, {
          ...manifest,
          updatedAt: this.clock(),
          recordCounts: {
            ...(manifest?.recordCounts || {}),
            failures: Number(manifest?.recordCounts?.failures || 0) + appended,
          },
        });
      }
      return { appended };
    });
  }

  appendProjections(projections) {
    return this.withLock(() => {
      const committedAt = this.clock();
      const records = (projections || []).map((projection) => ({
        ...projection,
        committedAt,
      }));
      const appended = this._appendUnique(
        this.paths.projections,
        'projectionId',
        records,
      );
      if (appended) {
        const manifest = this.manifest();
        atomicWriteJson(this.paths.manifest, {
          ...manifest,
          updatedAt: committedAt,
          recordCounts: {
            ...(manifest?.recordCounts || {}),
            projections: Number(manifest?.recordCounts?.projections || 0) + appended,
          },
        });
      }
      return { appended };
    });
  }

  appendPatch(patch) {
    return this.withLock(() => {
      const appended = this._appendUnique(
        this.paths.patches,
        'patchId',
        [{ ...patch, committedAt: this.clock() }],
      );
      if (appended) {
        const manifest = this.manifest();
        atomicWriteJson(this.paths.manifest, {
          ...manifest,
          updatedAt: this.clock(),
          recordCounts: {
            ...(manifest?.recordCounts || {}),
            patches: Number(manifest?.recordCounts?.patches || 0) + appended,
          },
        });
      }
      return { appended };
    });
  }


  resolvedState() { return this.resolved.resolvedState(); }
  resolvedEvidenceState() { return this.resolved.resolvedEvidenceState(); }
  projection(projectionId) { return this.projectionReader.projection(projectionId); }
  projectionsForPeriods(periodKeys) { return this.projectionReader.projectionsForPeriods(periodKeys); }
  projectionsForPeriod(periodKey) { return this.projectionReader.projectionsForPeriod(periodKey); }
  packetReviews() { return this.packetView.packetReviews(); }
  packets(options) { return this.packetView.packets(options); }
  packet(packetId, options) { return this.packetView.packet(packetId, options); }

  claims({ applyPatches = true } = {}) {
    if (applyPatches) return this.resolvedState().claims;
    return this.journals.latestRecords(this.paths.claims, 'claimId');
  }

  // 流式按 packetId 筛选 claims，若已有新鲜缓存则直接用，冷态不将整份 claims.jsonl 常驻进内存。
  claimsForPacket(packetId) {
    const target = String(packetId || '');
    if (!target) return [];
    const { latest } = this.journals.latestUncached(
      this.paths.claims,
      'claimId',
      null,
      (claim) => String(claim?.packetId || '') === target,
    );
    return [...latest.values()];
  }

  events({ applyPatches = true } = {}) {
    if (applyPatches) return this.resolvedState().events;
    return this.journals.latestRecords(this.paths.events, 'eventId');
  }

  projections({ applyPatches = true } = {}) {
    if (applyPatches) return this.resolvedState().projections;
    return this.journals.latestRecords(this.paths.projections, 'projectionId');
  }

  patches() {
    return this.journals.latestRecords(this.paths.patches, 'patchId');
  }

  failures() {
    return this.journals.latestRecords(this.paths.failures, 'failureId');
  }
}

module.exports = {
  DEFAULT_CURSOR,
  STORE_VERSION,
  SemanticMemoryStore,
  applyPacketReviews,
  appendFsynced,
  atomicWriteJson,
  ensurePrivateDirectory,
  jsonlHasId,
  readJson,
  readLatestJsonl,
  resolveSemanticState,
  sha256Json,
  visitJsonl,
};

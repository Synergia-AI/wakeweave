// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// Projection and recovery of heartbeat records in the shared append-only inbox.
// Other durable records still load when an old heartbeat projection is invalid.
const { isDeepStrictEqual } = require('node:util');
const { completePublicationRow } = require('./publication-byte-window');
const { blockState, PublicationBlocks, inlineLimit } = require('./publication-blocks');
const { PublicationIndex } = require('./inbox-publication-index');
const { PublicationByteWindow, publicationLocations, restorePublicationSnapshot, encodePublicationSnapshot } = require('./inbox-publication-snapshot');
const { InboxActivityIndex } = require('../../core/durable/inbox-activity-index');

/** @implements {import('../../core/contracts/durable-record-type.js').DurableRecordType} */
class InboxHeartbeat {
  constructor(append) {
    this.append = append;
    this.activity = new InboxActivityIndex();
    this.completeRow = completePublicationRow;
    this.publications = new PublicationIndex();
    this.heartbeatPublicationReady = false;
    this.heartbeatPublicationLegacyPending = false;
    this.heartbeatPublicationReconciliation = null;
    this.heartbeatPublicationUnavailable = false;
    this.heartbeatPublicationWriteUncertain = false;
    this.heartbeatPublicationOrigins = new Map();
    this.heartbeatPublicationOriginUnavailable = false;
  }

  get heartbeatPublications() { return this.publications.records; }
  get heartbeatPublicationIds() { return this.publications.ids; }
  get heartbeatPublicationTypes() { return this.publications.types; }

  restoreSnapshot(raw, file, offset) {
    return restorePublicationSnapshot(new PublicationByteWindow(file, offset, raw.length, null, raw), this);
  }
  restoreRange(fd, file, offset, length) {
    const window = new PublicationByteWindow(file, offset, length, fd);
    if (length > 65536 && !this.pendingBlocks
        && require('./heartbeat-publication-origin').restoreOrigins(window, this)) return true;
    return restorePublicationSnapshot(new PublicationByteWindow(file, offset, length, fd), this);
  }
  writeSnapshot(entry, file, offset, publish, appendLine) {
    if (entry.state === 'heartbeat-publication-origin-snapshot') {
      require('./heartbeat-publication-origin').writeOrigins(entry.heartbeatPublicationOrigins, appendLine);
      publish.push(() => { this.needsMigration = false; });
      return true;
    }
    if (entry.state !== 'heartbeat-publication-ready') return false;
    const positions = encodePublicationSnapshot(entry, file, offset, this.publications.snapshotRecords(), appendLine);
    publish.push(() => {
      this.publications.publishPositions(positions);
      this.needsMigration = false;
    });
    return true;
  }

  finishRestore() {
    if (this.pendingBlocks) this.heartbeatPublicationUnavailable = true;
  }

  restoreBlock(entry, source) {
    if (this.heartbeatPublicationReady || this.publications.length) throw Error('heartbeat_publication_blocks_conflict');
    if (entry.state === blockState) {
      this.pendingBlocks ??= new PublicationBlocks();
      this.pendingBlocks.add(entry, source.raw, source.offset);
      return;
    }
    const blocks = this.pendingBlocks;
    blocks.verify(entry);
    this.pendingBlocks = null;
    const window = new PublicationByteWindow(source.file, 0, blocks.length, source.fd, null, blocks);
    if (!restorePublicationSnapshot(window, this)) throw Error('heartbeat_publication_blocks_invalid');
  }

  get type() { return 'heartbeat'; }

  validateActivity(entry) { return this.activity.validate(entry); }

  validate(full) {
    if (full.state === blockState) throw Error('heartbeat_publication_blocks_reserved');
    this.activity.validate(full);
    require('./heartbeat-publication-origin').validateOriginEntry(full, this.heartbeatPublicationOrigins);
    if (full.state === 'heartbeat-publication-event' && !this.heartbeatPublicationReady) throw new Error('heartbeat_inbox_publication_not_ready');
    this.validateHeartbeatPublicationScope(full);
    const records = require('./heartbeat-inbox-publication').validatePublicationEntry(full,
      this.publications, this.heartbeatPublicationIds, this.heartbeatPublicationOrigins);
    if (full.state !== 'heartbeat-publication-ready' || this.heartbeatPublicationReady
        || Object.keys(full).some(key => !['at', 'state', 'heartbeatPublications', 'heartbeatPublicationLegacyPending'].includes(key))) return;
    let bytes = Buffer.byteLength(JSON.stringify({ ...full, heartbeatPublications: [] }));
    for (const record of full.heartbeatPublications) {
      bytes += Buffer.byteLength(JSON.stringify(record)) + 1;
      if (bytes > inlineLimit) return this.initialSnapshot(full, records);
    }
  }

  initialSnapshot(entry, records) {
    return (file, offset, appendLine) => {
      const pending = new PublicationIndex();
      encodePublicationSnapshot(entry, file, offset, records, appendLine, pending);
      return () => {
        this.publications = pending;
        this.heartbeatPublicationReady = true;
        this.heartbeatPublicationLegacyPending = entry.heartbeatPublicationLegacyPending === true;
      };
    };
  }

  locates(entry) { return !!entry.heartbeatPublication || Array.isArray(entry.heartbeatPublications); }

  index(full, source) {
    this.activity.index(full);
    this.indexHeartbeatPublication(full, false, source);
    this.indexHeartbeatPublicationOrigin(full);
  }

  restore(entry, source) {
    try { this.activity.index(entry); }
    catch (_) { this.activity.heartbeatActivityUnavailable = true; }
    try { this.indexHeartbeatPublication(entry, true, source); }
    catch (_) { this.heartbeatPublicationUnavailable = true; }
    try { this.indexHeartbeatPublicationOrigin(entry); }
    catch (_) { this.heartbeatPublicationOriginUnavailable = true; }
  }

  preventsCompaction() {
    return this.activity.heartbeatActivityUnavailable || this.heartbeatPublicationUnavailable || this.heartbeatPublicationWriteUncertain
        || this.heartbeatPublicationOriginUnavailable;
  }

  retainedRecords() {
    const index = this.publications;
    const activityRecords = [...this.activity.heartbeatActivities.values()].map(heartbeatActivity => ({ state: 'heartbeat-owner-activity', heartbeatActivity }));
    return [...(this.activity.heartbeatActivityReady ? [{ state: 'heartbeat-activity-source-ready', heartbeatActivities: [] }] : []),
      ...(this.heartbeatPublicationOrigins.size ? [{ state: 'heartbeat-publication-origin-snapshot',
        heartbeatPublicationOrigins: [...this.heartbeatPublicationOrigins.values()] }] : []),
      // 调用方仍能取完整记录，压缩器通过位置索引读取，不触发整条链的数组访问器。
      ...(this.heartbeatPublicationReady ? [{ state: 'heartbeat-publication-ready', get heartbeatPublications() { return index.records; },
        ...(this.heartbeatPublicationLegacyPending ? { heartbeatPublicationLegacyPending: true } : {}),
        ...(this.heartbeatPublicationReconciliation ? { heartbeatPublicationReconciliation: this.heartbeatPublicationReconciliation } : {}) }] : []),
      ...activityRecords];
  }

  indexHeartbeatPublicationOrigin(entry) {
    for (const original of require('./heartbeat-publication-origin').validateOriginEntry(entry, this.heartbeatPublicationOrigins)) {
      this.heartbeatPublicationOrigins.set(original.turnId, structuredClone(original));
    }
  }
  recordHeartbeatPublicationOrigin(plan, at = Date.now()) {
    if (this.heartbeatPublicationOriginUnavailable) throw new Error('publication_origin_unavailable');
    if (this.heartbeatPublicationWriteUncertain) throw new Error('heartbeat_journal_requires_reopen');
    const { stablePlan, makeOrigin } = require('./heartbeat-publication-origin');
    const frozen = stablePlan(plan);
    const prior = this.heartbeatPublicationOrigins.get(frozen.turnId);
    // Rewind/correction cannot overwrite the original birth observation.
    // Full lineage must still decide whether this is a genuinely first draft.
    if (prior) return structuredClone(prior);
    const origin = makeOrigin(frozen, at);
    require('./heartbeat-publication-origin').validateOriginEntry({ state: 'heartbeat-publication-origin',
      heartbeatPublicationOrigin: origin }, this.heartbeatPublicationOrigins);
    try { this.append({ state: 'heartbeat-publication-origin', heartbeatPublicationOrigin: origin }); }
    catch (error) { this.heartbeatPublicationWriteUncertain = true; throw error; }
    return structuredClone(origin);
  }
  indexHeartbeatPublication(entry, restored = false, source) {
    if (restored && (entry.state === blockState || this.pendingBlocks)) return this.restoreBlock(entry, source);
    if (entry.state === 'heartbeat-publication-event' && !this.heartbeatPublicationReady) throw new Error('heartbeat_inbox_publication_not_ready');
    this.validateHeartbeatPublicationScope(entry);
    const records = require('./heartbeat-inbox-publication').validatePublicationEntry(entry,
      this.publications, this.heartbeatPublicationIds, this.heartbeatPublicationOrigins);
    const locations = records.length && publicationLocations(entry, source);
    for (const record of records) {
      const location = locations?.get(record);
      // 热写调用可带 undefined 等不能往返 JSON 的值，原来直到重开都能读到它们。
      const exact = restored || location && isDeepStrictEqual(record, JSON.parse(location.bytes.toString('utf8')));
      this.publications.add(record, exact ? location : null);
    }
    if (entry.state === 'heartbeat-publication-ready') {
      this.heartbeatPublicationReady = true;
      this.heartbeatPublicationLegacyPending = entry.heartbeatPublicationLegacyPending === true;
    }
    if (entry.heartbeatPublicationReconciliation !== undefined) {
      this.heartbeatPublicationReconciliation = structuredClone(entry.heartbeatPublicationReconciliation);
      this.heartbeatPublicationLegacyPending = false;
    }
  }
  validateHeartbeatPublicationScope(entry) {
    if (entry.state === 'heartbeat-publication-reconciled' && (!this.heartbeatPublicationReady || !this.heartbeatPublicationLegacyPending)) {
      throw new Error('heartbeat_inbox_publication_scope_conflict');
    }
    if (entry.state === 'heartbeat-publication-event' && entry.heartbeatPublication?.type === 'bridge_publication_adopted'
        && !this.heartbeatPublicationLegacyPending) throw new Error('heartbeat_inbox_publication_scope_invalid');
    if (entry.state === 'heartbeat-publication-ready' && this.heartbeatPublicationReady
        && (entry.heartbeatPublicationLegacyPending === true) !== this.heartbeatPublicationLegacyPending) {
      throw new Error('heartbeat_inbox_publication_scope_conflict');
    }
  }

  initializeHeartbeatPublication(records, { legacyPending = false } = {}) {
    if (this.heartbeatPublicationUnavailable) throw new Error('heartbeat_inbox_publication_unavailable');
    if (this.heartbeatPublicationWriteUncertain) throw new Error('heartbeat_journal_requires_reopen');
    if (!this.heartbeatPublicationReady) {
      try { this.append({ state: 'heartbeat-publication-ready', heartbeatPublications: records,
        ...(legacyPending ? { heartbeatPublicationLegacyPending: true } : {}) }); }
      catch (error) { this.heartbeatPublicationWriteUncertain = true; throw error; }
    }
  }

  initializeHeartbeatActivity(activities) {
    if (!this.activity.heartbeatActivityReady) this.append({ state: 'heartbeat-activity-source-ready', heartbeatActivities: activities });
  }

  recordHeartbeatActivity(payload) {
    this.activity.validate({ heartbeatActivity: payload });
    if (!this.activity.heartbeatActivities.has(payload.updateId)) this.append({ state: 'heartbeat-owner-activity', heartbeatActivity: payload });
  }

}

module.exports = { InboxHeartbeat };

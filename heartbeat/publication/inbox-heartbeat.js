// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// Projection and recovery of heartbeat records in the shared append-only inbox.
// Other durable records still load when an old heartbeat projection is invalid.
const { isDeepStrictEqual } = require('node:util');
const { PublicationIndex } = require('./inbox-publication-index');
const { PublicationByteWindow, publicationLocations, restorePublicationSnapshot, encodePublicationSnapshot } = require('./inbox-publication-snapshot');
const { InboxActivityIndex } = require('../../core/durable/inbox-activity-index');

/** @implements {import('../../core/contracts/durable-record-type.js').DurableRecordType} */
class InboxHeartbeat {
  constructor(append) {
    this.append = append;
    this.activity = new InboxActivityIndex();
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
    return restorePublicationSnapshot(new PublicationByteWindow(file, offset, length, fd), this);
  }
  encodeSnapshot(entry, file, offset, publish) { return encodePublicationSnapshot(entry, file, offset, publish, this.publications); }

  get type() { return 'heartbeat'; }

  validateActivity(entry) { return this.activity.validate(entry); }

  validate(full) {
    this.activity.validate(full);
    require('./heartbeat-publication-origin').validateOriginEntry(full, this.heartbeatPublicationOrigins);
    if (full.state === 'heartbeat-publication-event' && !this.heartbeatPublicationReady) throw new Error('heartbeat_inbox_publication_not_ready');
    this.validateHeartbeatPublicationScope(full);
    require('./heartbeat-inbox-publication').validatePublicationEntry(full,
      this.publications, this.heartbeatPublicationIds, this.heartbeatPublicationOrigins);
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
    const activityRecords = [...this.activity.heartbeatActivities.values()].map(heartbeatActivity => ({ state: 'heartbeat-owner-activity', heartbeatActivity }));
    return [...(this.activity.heartbeatActivityReady ? [{ state: 'heartbeat-activity-source-ready', heartbeatActivities: [] }] : []),
      ...(this.heartbeatPublicationOrigins.size ? [{ state: 'heartbeat-publication-origin-snapshot',
        heartbeatPublicationOrigins: [...this.heartbeatPublicationOrigins.values()] }] : []),
      ...(this.heartbeatPublicationReady ? [{ state: 'heartbeat-publication-ready', heartbeatPublications: this.heartbeatPublications,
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

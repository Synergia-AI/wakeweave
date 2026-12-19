// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { HeartbeatStore } = require('../core/heartbeat-store');
const { recordHash, nextRecord } = require('./heartbeat-publication-records');
const PUBLICATION_TYPES = new Set(['bridge_publication_plan', 'bridge_publication_attempt',
  'bridge_publication_result', 'bridge_publication_complete', 'bridge_publication_deferred', 'bridge_publication_engine_recorded',
  'bridge_publication_adopted', 'bridge_publication_operator']);
function publicationEntryRecords(entry) {
  if (['heartbeat-publication-ready', 'heartbeat-publication-reconciled'].includes(entry.state)) {
    if (!Array.isArray(entry.heartbeatPublications)) throw new Error('heartbeat_inbox_publication_invalid');
    return entry.heartbeatPublications;
  }
  if (entry.state === 'heartbeat-publication-event') return [entry.heartbeatPublication];
  if (entry.heartbeatPublication !== undefined || entry.heartbeatPublications !== undefined) {
    throw new Error('heartbeat_inbox_publication_invalid');
  }
  return [];
}
function validatePublicationRecord(record, origins) {
  if (!record || record.version !== 1 || typeof record.id !== 'string' || !record.id
      || !PUBLICATION_TYPES.has(record.type) || !record.payload || typeof record.payload !== 'object' || Array.isArray(record.payload)
      || !Number.isSafeInteger(record.at) || record.at < 0 || record.hash !== recordHash(record)) {
    throw new Error('heartbeat_inbox_publication_invalid');
  }
  if (record.type === 'bridge_publication_adopted') require('./heartbeat-publication-scope').validateAdoptedRecord(record, origins);
}
function isNewPublication(record, prior, nextSeq, previousHash) {
  if (prior) {
    if (JSON.stringify(prior) !== JSON.stringify(record)) throw new Error('heartbeat_inbox_publication_conflict');
    return false;
  }
  if (record.seq !== nextSeq || record.previousHash !== previousHash) throw new Error('heartbeat_inbox_publication_integrity');
  return true;
}
function validateReadyScope(entry, adopted) {
  const { heartbeatPublicationLegacyPending: pending, heartbeatPublicationReconciliation: proof } = entry;
  if (pending !== undefined && typeof pending !== 'boolean') throw new Error('heartbeat_inbox_publication_invalid');
  if (pending ? !adopted || proof !== undefined : adopted && proof === undefined) {
    throw new Error('heartbeat_inbox_publication_scope_invalid');
  }
}
function validatePublicationEntry(entry, records, ids, origins = new Map()) {
  if (entry.heartbeatPublicationReconciliation !== undefined
      && !['heartbeat-publication-ready', 'heartbeat-publication-reconciled'].includes(entry.state)) {
    throw new Error('heartbeat_inbox_publication_invalid');
  }
  const incoming = publicationEntryRecords(entry), accepted = [], seen = new Map();
  if (entry.state === 'heartbeat-publication-ready') {
    validateReadyScope(entry, incoming.some(record => record?.type === 'bridge_publication_adopted'));
  } else if (entry.heartbeatPublicationLegacyPending !== undefined) throw new Error('heartbeat_inbox_publication_invalid');
  let length = records.length, previousHash = records.lastHash !== undefined ? records.lastHash : records.at(-1)?.hash ?? null;
  for (const record of incoming) {
    validatePublicationRecord(record, origins);
    const prior = seen.get(record.id) ?? ids.get(record.id);
    if (!isNewPublication(record, prior, length + 1, previousHash)) continue;
    accepted.push(record); seen.set(record.id, record); length++; previousHash = record.hash;
  }
  if (entry.heartbeatPublicationReconciliation !== undefined || entry.state === 'heartbeat-publication-reconciled') {
    if (entry.state === 'heartbeat-publication-reconciled'
        && entry.heartbeatPublicationReconciliation?.nativePrefixSeq !== records.length) {
      throw new Error('publication_legacy_reconciliation_invalid');
    }
    const importedCount = require('./heartbeat-publication-reconciliation').validateReconciliation(entry.heartbeatPublicationReconciliation, [...records, ...accepted]);
    if (entry.state === 'heartbeat-publication-reconciled' && accepted.length !== importedCount) {
      throw new Error('publication_legacy_reconciliation_incomplete');
    }
  }
  return accepted;
}
function reduceAdoptedScope(scope, record) {
  for (const effect of record.payload.plan.frozenIntents) scope.set(effect.effectId, effect.contentHash);
  return scope;
}

// Original inbox owns disk writes/compaction. This adapter does not add a sender,
// identity, poller or second authoritative journal.
class InboxPublicationStore {
  constructor({ inbox, legacyStore, adoption = null }) {
    this.inbox = inbox;
    this.directory = require('node:path').dirname(inbox.filePath);
    this.projections = new Map();
    this.adoptedScope = new Map();
    this.adoptedCount = 0;
    this.writable = true;
    if (inbox.heartbeatPublicationWriteUncertain) throw new Error('heartbeat_journal_requires_reopen');
    if (inbox.heartbeatPublicationUnavailable) throw new Error('heartbeat_inbox_publication_unavailable');
    if (inbox.heartbeatPublicationLegacyPending && inbox.heartbeatPublicationOriginUnavailable) {
      throw new Error('publication_adoption_origin_unavailable');
    }
    if (!inbox.heartbeatPublicationReady) {
      let originals;
      try { originals = (typeof legacyStore === 'function' ? legacyStore() : legacyStore).entries(); }
      catch (_) {
        if (!adoption) throw new Error('heartbeat_publication_migration_unavailable');
        const payload = require('./heartbeat-publication-scope').validateAdoption(inbox, adoption.plan, adoption.proof);
        const seed = [nextRecord([], 'bridge_publication_adopted', payload, `${payload.plan.turnId}:native-adopted`, Date.now())];
        // Explicitly unresolved legacy, never a ready-empty receipt history.
        inbox.initializeHeartbeatPublication(seed, { legacyPending: true });
        return;
      }
      const seed = [];
      for (const original of originals) if (PUBLICATION_TYPES.has(original.type)) {
        seed.push(nextRecord(seed, original.type, original.payload, original.id, original.at));
      }
      inbox.initializeHeartbeatPublication(seed);
    }
  }
  get available() { return this.writable && !this.inbox.heartbeatPublicationUnavailable && !this.inbox.heartbeatPublicationWriteUncertain; }
  get records() { return this.inbox.heartbeatPublications; }
  get ids() { return this.inbox.heartbeatPublicationIds; }
  get recordsByType() { return this.inbox.heartbeatPublicationTypes; }
  get receiptRecovery() { return this.inbox.heartbeatReceiptRecovery; }
  get chain() { return this.inbox.heartbeatPublicationTail ?? this.records; }
  get lastSeq() { return this.chain.length; }
  canDeliver(effectId, contentHash = null) {
    if (!this.inbox.heartbeatPublicationLegacyPending) return true;
    if (this.inbox.heartbeatPublicationOriginUnavailable) return false;
    // 只推进接管记录的游标，其他类型无需打开原件。
    const adopted = this.recordsByType.get('bridge_publication_adopted') ?? [];
    try {
      for (; this.adoptedCount < adopted.length; this.adoptedCount++) {
        reduceAdoptedScope(this.adoptedScope, adopted[this.adoptedCount]);
      }
    } catch (error) {
      this.adoptedScope.clear();
      this.adoptedCount = 0;
      throw error;
    }
    return this.adoptedScope.has(effectId)
      && (contentHash === null || this.adoptedScope.get(effectId) === contentHash);
  }
  adoptForeground(plan, proof) {
    if (!this.inbox.heartbeatPublicationLegacyPending) throw new Error('publication_adoption_not_pending');
    const payload = require('./heartbeat-publication-scope').validateAdoption(this.inbox, plan, proof);
    const id = `${payload.plan.turnId}:native-adopted`, prior = this.ids.get(id);
    if (prior) {
      if (JSON.stringify(prior.payload.plan) !== JSON.stringify(payload.plan) || prior.payload.originHash !== payload.originHash) {
        throw new Error('publication_adoption_conflict');
      }
      return structuredClone(prior);
    }
    return this.append('bridge_publication_adopted', payload, { id });
  }
  reconcileLegacy(originals) {
    if (!this.available) throw new Error('heartbeat_journal_requires_reopen');
    if (!this.inbox.heartbeatPublicationLegacyPending) return false;
    if (this.inbox.heartbeatPublicationOriginUnavailable) throw new Error('publication_adoption_origin_unavailable');
    const { records, proof } = require('./heartbeat-publication-reconciliation').buildReconciliation(this.records, originals);
    const entry = { state: 'heartbeat-publication-reconciled', heartbeatPublications: records,
      heartbeatPublicationReconciliation: proof };
    validatePublicationEntry(entry, this.records, this.ids, this.inbox.heartbeatPublicationOrigins);
    try { this.inbox.append(entry); }
    catch (error) { this.writable = false; this.inbox.heartbeatPublicationWriteUncertain = true; throw error; }
    return true;
  }
  append(type, payload, { id, at = Date.now() } = {}) {
    if (!this.available) throw new Error('heartbeat_journal_requires_reopen');
    if (this.inbox.heartbeatPublicationLegacyPending && type !== 'bridge_publication_adopted') {
      const attempt = !payload.effectId && payload.requestId && this.ids.get(payload.requestId);
      const effectId = payload.effectId || (attempt?.type === 'bridge_publication_attempt' && attempt.payload.effectId);
      if (!effectId || !this.canDeliver(effectId, payload.contentHash ?? null)) throw new Error('publication_legacy_effect_unverified');
    }
    const prior = this.ids.get(id);
    if (prior) {
      if (prior.type !== type || JSON.stringify(prior.payload) !== JSON.stringify(payload)) throw new Error('heartbeat_event_conflict');
      return structuredClone(prior);
    }
    const record = nextRecord(this.chain, type, payload, id, at);
    // Validate before any disk write; same hash/seq contract on load and compact.
    validatePublicationEntry({ state: 'heartbeat-publication-event', heartbeatPublication: record }, this.chain, this.ids,
      this.inbox.heartbeatPublicationOrigins);
    try { this.inbox.append({ state: 'heartbeat-publication-event', heartbeatPublication: record }); }
    catch (error) { this.writable = false; this.inbox.heartbeatPublicationWriteUncertain = true; throw error; }
    return structuredClone(record);
  }
  entries(options) { return HeartbeatStore.prototype.entries.call(this, options); }
  has(id) { return this.ids.has(id); }
  get(id) {
    if (this.inbox.copyHeartbeatPublication) return this.inbox.copyHeartbeatPublication(id);
    return HeartbeatStore.prototype.get.call(this, id);
  }
  project(reducer, initial, options) { return HeartbeatStore.prototype.project.call(this, reducer, initial, options); }
}
module.exports = { InboxPublicationStore, validateReadyScope, validatePublicationRecord, isNewPublication, validatePublicationEntry, nextRecord };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const {
  EVENT_CLAIM_FIELDS,
  addDependency,
  buildResolvedStateMetadata,
  projectionSupportIds,
  resolveSemanticState,
} = require('./semantic-state-resolution.js');

class SemanticResolvedView {
  constructor({ paths, journals, entitiesSnapshot, storeVersion, testHooks }) {
    this.paths = paths;
    this.journals = journals;
    this.entitiesSnapshot = entitiesSnapshot;
    this.storeVersion = storeVersion;
    this.testHooks = testHooks;
    this._resolvedStateCache = null;
    this._resolvedEvidenceCache = null;
  }

  invalidate() {
    this._resolvedStateCache = null;
    this._resolvedEvidenceCache = null;
  }

  invalidateResolvedState() {
    this._resolvedStateCache = null;
  }

  afterAppend(prior, unchangedIndex, type, records, revision) {
    if (type !== 'projections') this._resolvedEvidenceCache = null;
    const incremented = prior && unchangedIndex && prior === this._resolvedStateCache
      && this._incrementResolvedUnique(type, records, revision);
    if (!incremented) this._resolvedStateCache = null;
  }

  journalType(filePath) {
    if (filePath === this.paths.claims) return 'claims';
    if (filePath === this.paths.events) return 'events';
    if (filePath === this.paths.projections) return 'projections';
    if (filePath === this.paths.patches) return 'patches';
    return null;
  }

  _semanticSnapshots() {
    const claims = this.journals.index(this.paths.claims, 'claimId');
    const events = this.journals.index(this.paths.events, 'eventId');
    const projections = this.journals.index(this.paths.projections, 'projectionId');
    const patches = this.journals.index(this.paths.patches, 'patchId');
    const entities = this.journals.stableJsonSnapshot(
      this.paths.entities,
      { schemaVersion: this.storeVersion, entities: [] },
    );
    return {
      claims,
      events,
      projections,
      patches,
      entities,
      revisions: {
        claims: claims.revision,
        events: events.revision,
        projections: projections.revision,
        patches: patches.revision,
        entities: entities.revision,
      },
    };
  }

  current() {
    if (!this._resolvedStateCache) return null;
    const snapshots = this._semanticSnapshots();
    const current = Object.entries(snapshots.revisions).every(
      ([key, revision]) => this._resolvedStateCache.revisions[key] === revision,
    );
    return current ? this._resolvedStateCache : null;
  }

  _incrementResolvedUnique(type, records, revision) {
    const cache = this._resolvedStateCache;
    if (!cache || !['claims', 'events', 'projections'].includes(type)) return false;
    const state = cache.state;
    const metadata = cache.metadata;
    const singular = type.slice(0, -1);
    const idField = `${singular}Id`;

    // Preflight the whole delta before mutating the cached state. Forward
    // references and dormant human patches can make a new id change older
    // effective records; those rare cases deliberately fall back to the full,
    // authoritative resolver instead of guessing incrementally.
    for (const record of records) {
      const id = String(record?.[idField] || '');
      const effectiveMap = metadata[`${type}ById`];
      if (!id || effectiveMap.has(id)) return false;
      if (metadata.patchTargets.has(`${singular}\0${id}`)) return false;
      if (type === 'claims') {
        if (metadata.patchedClaimIds.has(id)) return false;
        if (
          metadata.eventsByMissingClaimId.has(id)
          || metadata.projectionsByMissingClaimId.has(id)
        ) return false;
      }
      if (type === 'events') {
        if (metadata.patchedEventIds.has(id)) return false;
        if (metadata.projectionsByMissingEventId.has(id)) return false;
        const claimIds = EVENT_CLAIM_FIELDS.flatMap((field) => record[field] || []).map(String);
        if (claimIds.some((claimId) => metadata.patchedClaimIds.has(claimId))) return false;
      }
      if (type === 'projections') {
        const supports = projectionSupportIds(record);
        if ([...supports.claimIds].some(
          (claimId) => metadata.patchedClaimIds.has(claimId),
        )) return false;
        if ([...supports.eventIds].some(
          (eventId) => metadata.patchedEventIds.has(eventId),
        )) return false;
        const periodKey = record?.period?.key;
        if (
          record?.projectionType
          && periodKey
          && metadata.patchedProjectionPeriods.has(
            `${record.projectionType}\0${periodKey}`,
          )
        ) return false;
      }
    }

    const appended = [];
    for (const record of records) {
      const effective = { ...record };
      const id = String(effective[idField]);
      if (type === 'events') {
        const claimIds = EVENT_CLAIM_FIELDS.flatMap(
          (field) => effective[field] || [],
        ).map(String);
        if (claimIds.some((claimId) => (
          !metadata.claimsById.has(claimId)
          || metadata.claimsById.get(claimId)?.verificationStatus !== 'supported'
        ))) {
          effective.status = 'invalidated';
          effective.stale = true;
          effective.staleReason = 'supporting_claim_changed';
          cache.state.cascade.event = [...new Set([
            ...(cache.state.cascade.event || []),
            id,
          ])].sort();
        }
      }
      if (type === 'projections' && !effective.humanContent && !effective.humanAuthoredPeriod) {
        const supports = projectionSupportIds(effective);
        const stale = [...supports.claimIds].some((claimId) => (
          !metadata.claimsById.has(claimId)
          || metadata.claimsById.get(claimId)?.verificationStatus !== 'supported'
        )) || [...supports.eventIds].some((eventId) => (
          !metadata.eventsById.has(eventId)
          || metadata.eventsById.get(eventId)?.status !== 'accepted'
        ));
        if (stale) {
          effective.status = 'stale';
          effective.stale = true;
          effective.autoEffective = false;
          effective.staleReason = 'supporting_semantic_record_changed';
          cache.state.cascade.projection = [...new Set([
            ...(cache.state.cascade.projection || []),
            id,
          ])].sort();
        }
      }
      appended.push(effective);
    }

    for (const effective of appended) {
      const id = String(effective[idField]);
      state[type].push(effective);
      metadata[`${type}ById`].set(id, effective);
      if (type === 'events') {
        for (const claimId of EVENT_CLAIM_FIELDS.flatMap(
          (field) => effective[field] || [],
        )) {
          if (!metadata.claimsById.has(String(claimId))) {
            addDependency(metadata.eventsByMissingClaimId, claimId, id);
          }
        }
      }
      if (type === 'projections') {
        const supports = projectionSupportIds(effective);
        for (const claimId of supports.claimIds) {
          if (!metadata.claimsById.has(claimId)) {
            addDependency(metadata.projectionsByMissingClaimId, claimId, id);
          }
        }
        for (const eventId of supports.eventIds) {
          if (!metadata.eventsById.has(eventId)) {
            addDependency(metadata.projectionsByMissingEventId, eventId, id);
          }
        }
      }
    }
    cache.revisions[type] = revision;
    if (typeof this.testHooks?.onResolvedStateIncrement === 'function') {
      this.testHooks.onResolvedStateIncrement({ type, records: appended.length });
    }
    return true;
  }

  resolvedState() {
    const snapshots = this._semanticSnapshots();
    const { claims, events, projections, patches, entities, revisions } = snapshots;
    if (
      this._resolvedStateCache
      && Object.entries(revisions).every(
        ([key, revision]) => this._resolvedStateCache.revisions[key] === revision,
      )
    ) {
      return this._resolvedStateCache.state;
    }
    const state = resolveSemanticState({
      claims: [...claims.latest.values()],
      events: [...events.latest.values()],
      projections: [...projections.latest.values()],
      entities: entities.value.entities || [],
      patches: [...patches.latest.values()],
    });
    this._resolvedStateCache = {
      revisions,
      state,
      metadata: buildResolvedStateMetadata(state, [...patches.latest.values()]),
    };
    if (typeof this.testHooks?.onResolvedStateRebuild === 'function') {
      this.testHooks.onResolvedStateRebuild({
        counts: {
          claims: state.claims.length,
          events: state.events.length,
          projections: state.projections.length,
          patches: patches.latest.size,
        },
      });
    }
    return state;
  }

  resolvedEvidenceState() {
    const claims = this.journals.index(this.paths.claims, 'claimId');
    const events = this.journals.index(this.paths.events, 'eventId');
    const patches = this.journals.index(this.paths.patches, 'patchId');
    const entities = this.journals.stableJsonSnapshot(
      this.paths.entities,
      { schemaVersion: this.storeVersion, entities: [] },
    );
    const revisions = {
      claims: claims.revision,
      events: events.revision,
      patches: patches.revision,
      entities: entities.revision,
    };
    if (
      this._resolvedEvidenceCache
      && Object.entries(revisions).every(
        ([key, revision]) => this._resolvedEvidenceCache.revisions[key] === revision,
      )
    ) {
      return this._resolvedEvidenceCache.state;
    }
    const state = resolveSemanticState({
      claims: [...claims.latest.values()],
      events: [...events.latest.values()],
      patches: [...patches.latest.values()],
      entities: entities.value.entities || [],
    });
    if (Array.isArray(state.claims)) Object.freeze(state.claims);
    if (Array.isArray(state.events)) Object.freeze(state.events);
    if (Array.isArray(state.projections)) Object.freeze(state.projections);
    if (Array.isArray(state.entities)) Object.freeze(state.entities);
    Object.freeze(state);
    this._resolvedEvidenceCache = { revisions, state };
    return state;
  }
}

module.exports = {
  SemanticResolvedView,
};

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const EVENT_CLAIM_FIELDS = Object.freeze([
  'initialStateClaimIds',
  'triggerClaimIds',
  'interpretationClaimIds',
  'emotionOrStanceClaimIds',
  'actionClaimIds',
  'consequenceClaimIds',
  'laterActionClaimIds',
  'repairClaimIds',
  'unresolvedClaimIds',
]);

function applyHumanPatch(state, patch, changed, changedAt) {
  const targetType = String(patch?.targetType || '');
  const targetId = String(patch?.targetId || '');
  const operation = String(patch?.operation || '');
  const bucketByType = {
    claim: 'claims',
    event: 'events',
    projection: 'projections',
    entity: 'entities',
  };
  const idFieldByType = {
    claim: 'claimId',
    event: 'eventId',
    projection: 'projectionId',
    entity: 'entityId',
  };
  const bucket = bucketByType[targetType];
  if (!bucket) return;
  if (targetType === 'projection' && patch?.scope === 'period') {
    const source = patch?.selector && typeof patch.selector === 'object'
      ? patch.selector
      : {
          projectionType: patch?.before?.projectionType,
          periodKey: patch?.before?.period?.key,
        };
    if (!source.projectionType || !source.periodKey) return;
    const effectiveFrom = source.effectiveFromCreatedAt
      || patch?.before?.createdAt
      || patch?.before?.committedAt
      || null;
    const effectiveFromAt = Date.parse(effectiveFrom || '');
    const recordAt = (record) => {
      const createdAt = Date.parse(record?.createdAt || '');
      if (!Number.isNaN(createdAt)) return createdAt;
      const committedAt = Date.parse(record?.committedAt || '');
      return Number.isNaN(committedAt) ? 0 : committedAt;
    };
    const matchingIds = [...state.projections]
      .filter(([, projection]) => (
        projection?.projectionType === source.projectionType
        && projection?.period?.key === source.periodKey
        && (
          projection?.projectionId === targetId
          || (
            effectiveFrom
            && !Number.isNaN(effectiveFromAt)
            && recordAt(projection) >= effectiveFromAt
          )
        )
      ))
      .map(([projectionId]) => projectionId);
    for (const projectionId of matchingIds) {
      applyHumanPatch(state, {
        ...patch,
        scope: 'single',
        targetId: projectionId,
        periodScoped: true,
      }, changed, changedAt);
    }
    return;
  }
  if (!state[bucket].has(targetId)) return;
  const target = state[bucket].get(targetId);
  const patchAt = Number.isNaN(Date.parse(patch?.createdAt || ''))
    ? Number.POSITIVE_INFINITY
    : Date.parse(patch.createdAt);
  const markChanged = (type, id) => {
    const key = String(id);
    changed[type].add(key);
    changedAt[type].set(key, Math.max(changedAt[type].get(key) || 0, patchAt));
  };
  if (['correct', 'clarify'].includes(operation)) {
    const next = { ...target, ...(patch.after || {}), humanAuthored: true };
    next[idFieldByType[targetType]] = target[idFieldByType[targetType]];
    if (targetType === 'claim') next.verificationStatus = 'supported';
    if (targetType === 'event') next.status = 'accepted';
    if (targetType === 'projection') {
      const humanContent = String(patch?.after?.humanContent || '').trim();
      const humanSentences = Array.isArray(patch?.after?.sentences)
        ? patch.after.sentences.some((sentence) => String(sentence?.text || '').trim())
        : false;
      if (humanContent || humanSentences) {
        next.status = 'accepted';
        next.stale = false;
      }
      if (patch.periodScoped === true) next.humanAuthoredPeriod = true;
    }
    state[bucket].set(targetId, next);
    markChanged(targetType, targetId);
    return;
  }
  if (operation === 'invalidate') {
    const next = { ...target, humanAuthored: true };
    if (targetType === 'claim') next.verificationStatus = 'invalidated';
    if (targetType === 'event') next.status = 'invalidated';
    if (targetType === 'projection') {
      next.status = 'invalidated';
      next.stale = true;
    }
    if (targetType === 'entity') next.invalidated = true;
    state[bucket].set(targetId, next);
    markChanged(targetType, targetId);
    return;
  }
  if (operation === 'split' && ['claim', 'event'].includes(targetType)) {
    const replacements = Array.isArray(patch.after?.replacements)
      ? patch.after.replacements
      : [];
    if (replacements.length < 2) return;
    applyHumanPatch(state, { ...patch, operation: 'invalidate' }, changed, changedAt);
    for (const replacement of replacements) {
      const replacementId = String(replacement?.[idFieldByType[targetType]] || '');
      if (!replacementId) continue;
      const next = { ...replacement, humanAuthored: true };
      if (targetType === 'claim') next.verificationStatus = 'supported';
      else next.status = 'accepted';
      state[bucket].set(replacementId, next);
      markChanged(targetType, replacementId);
    }
    return;
  }
  if (operation === 'merge' && ['claim', 'event'].includes(targetType)) {
    const sourceIds = Array.isArray(patch.after?.sourceIds) ? patch.after.sourceIds : [];
    const merged = patch.after?.merged;
    if (sourceIds.length < 2 || !merged || typeof merged !== 'object') return;
    for (const sourceId of sourceIds) {
      applyHumanPatch(state, {
        targetType,
        targetId: String(sourceId),
        operation: 'invalidate',
        createdAt: patch.createdAt,
      }, changed, changedAt);
    }
    const mergedId = String(merged[idFieldByType[targetType]] || '');
    if (!mergedId) return;
    const next = { ...merged, humanAuthored: true };
    if (targetType === 'claim') next.verificationStatus = 'supported';
    else next.status = 'accepted';
    state[bucket].set(mergedId, next);
    markChanged(targetType, mergedId);
  }
}

// 把一个记录里所有字符串和数字（含嵌套数组、对象）按 String() 收进 set，
// 用来圈出 projectionsForPeriods 需要读的 claim/event id。宁多勿少。
function collectStrings(value, out) {
  if (typeof value === 'string' || typeof value === 'number') {
    out.add(String(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
    return;
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectStrings(item, out);
  }
}

function resolveSemanticState({
  claims = [],
  events = [],
  projections = [],
  entities = [],
  patches = [],
} = {}) {
  const state = {
    claims: new Map(claims.map((record) => [String(record.claimId), { ...record }])),
    events: new Map(events.map((record) => [String(record.eventId), { ...record }])),
    projections: new Map(
      projections.map((record) => [String(record.projectionId), { ...record }]),
    ),
    entities: new Map(entities.map((record) => [String(record.entityId), { ...record }])),
  };
  const changed = {
    claim: new Set(),
    event: new Set(),
    projection: new Set(),
    entity: new Set(),
  };
  const changedAt = {
    claim: new Map(),
    event: new Map(),
    projection: new Map(),
    entity: new Map(),
  };
  for (const patch of patches) applyHumanPatch(state, patch, changed, changedAt);
  const recordAt = (record) => {
    let latest = 0;
    for (const value of [record?.committedAt, record?.createdAt, record?.updatedAt]) {
      const timestamp = Date.parse(value || '');
      if (!Number.isNaN(timestamp)) latest = Math.max(latest, timestamp);
    }
    return latest;
  };
  const invalidClaims = new Set(
    [...state.claims].filter(([, claim]) => claim.verificationStatus !== 'supported')
      .map(([claimId]) => claimId),
  );
  for (const [eventId, event] of state.events) {
    const refs = new Set(EVENT_CLAIM_FIELDS.flatMap((field) => event[field] || []).map(String));
    if (![...refs].some((id) => (
      !state.claims.has(id)
      || invalidClaims.has(id)
      || (changed.claim.has(id) && recordAt(event) <= (changedAt.claim.get(id) || 0))
    ))) continue;
    state.events.set(eventId, {
      ...event,
      status: 'invalidated',
      stale: true,
      staleReason: 'supporting_claim_changed',
    });
    changed.event.add(eventId);
  }
  const invalidEvents = new Set(
    [...state.events].filter(([, event]) => event.status !== 'accepted')
      .map(([eventId]) => eventId),
  );
  for (const [projectionId, projection] of state.projections) {
    if (projection.humanContent || projection.humanAuthoredPeriod) continue;
    const claimRefs = new Set((projection.supportClaimIds || []).map(String));
    const eventRefs = new Set((projection.supportEventIds || []).map(String));
    for (const sentence of projection.sentences || []) {
      (sentence.supportClaimIds || []).forEach((id) => claimRefs.add(String(id)));
      (sentence.supportEventIds || []).forEach((id) => eventRefs.add(String(id)));
    }
    const projectionAt = recordAt(projection);
    const stale = [...claimRefs].some((id) => (
      !state.claims.has(id)
      || invalidClaims.has(id)
      || (changed.claim.has(id) && projectionAt <= (changedAt.claim.get(id) || 0))
    )) || [...eventRefs].some((id) => (
      !state.events.has(id)
      || invalidEvents.has(id)
      || (changed.event.has(id) && projectionAt <= (changedAt.event.get(id) || 0))
    ));
    if (!stale) continue;
    state.projections.set(projectionId, {
      ...projection,
      status: 'stale',
      stale: true,
      autoEffective: false,
      staleReason: 'supporting_semantic_record_changed',
    });
    changed.projection.add(projectionId);
  }
  return {
    claims: [...state.claims.values()],
    events: [...state.events.values()],
    projections: [...state.projections.values()],
    entities: [...state.entities.values()],
    cascade: Object.fromEntries(
      Object.entries(changed).map(([type, ids]) => [type, [...ids].sort()]),
    ),
  };
}

function addDependency(index, supportId, dependentId) {
  const key = String(supportId || '');
  if (!key) return;
  if (!index.has(key)) index.set(key, new Set());
  index.get(key).add(String(dependentId));
}

function projectionSupportIds(projection) {
  const claimIds = new Set((projection?.supportClaimIds || []).map(String));
  const eventIds = new Set((projection?.supportEventIds || []).map(String));
  for (const sentence of projection?.sentences || []) {
    (sentence.supportClaimIds || []).forEach((id) => claimIds.add(String(id)));
    (sentence.supportEventIds || []).forEach((id) => eventIds.add(String(id)));
  }
  return { claimIds, eventIds };
}

function buildResolvedStateMetadata(state, patches = []) {
  const metadata = {
    claimsById: new Map(),
    eventsById: new Map(),
    projectionsById: new Map(),
    eventsByMissingClaimId: new Map(),
    projectionsByMissingClaimId: new Map(),
    projectionsByMissingEventId: new Map(),
    patchTargets: new Set(),
    patchedClaimIds: new Set(),
    patchedEventIds: new Set(),
    patchedProjectionPeriods: new Set(),
  };
  for (const claim of state.claims || []) {
    metadata.claimsById.set(String(claim.claimId), claim);
  }
  for (const event of state.events || []) {
    const eventId = String(event.eventId);
    metadata.eventsById.set(eventId, event);
    for (const claimId of EVENT_CLAIM_FIELDS.flatMap((field) => event[field] || [])) {
      if (!metadata.claimsById.has(String(claimId))) {
        addDependency(metadata.eventsByMissingClaimId, claimId, eventId);
      }
    }
  }
  for (const projection of state.projections || []) {
    const projectionId = String(projection.projectionId);
    metadata.projectionsById.set(projectionId, projection);
    const supports = projectionSupportIds(projection);
    for (const claimId of supports.claimIds) {
      if (!metadata.claimsById.has(claimId)) {
        addDependency(metadata.projectionsByMissingClaimId, claimId, projectionId);
      }
    }
    for (const eventId of supports.eventIds) {
      if (!metadata.eventsById.has(eventId)) {
        addDependency(metadata.projectionsByMissingEventId, eventId, projectionId);
      }
    }
  }
  for (const patch of patches || []) {
    const targetType = String(patch?.targetType || '');
    const targetId = String(patch?.targetId || '');
    if (targetType && targetId) metadata.patchTargets.add(`${targetType}\0${targetId}`);
    const patchedIds = targetType === 'claim'
      ? metadata.patchedClaimIds
      : targetType === 'event'
        ? metadata.patchedEventIds
        : null;
    if (patchedIds && targetId) patchedIds.add(targetId);
    if (patchedIds && patch?.operation === 'merge') {
      for (const sourceId of patch?.after?.sourceIds || []) patchedIds.add(String(sourceId));
      const mergedId = patch?.after?.merged?.[
        targetType === 'claim' ? 'claimId' : 'eventId'
      ];
      if (mergedId) patchedIds.add(String(mergedId));
    }
    if (patchedIds && patch?.operation === 'split') {
      for (const replacement of patch?.after?.replacements || []) {
        const replacementId = replacement?.[
          targetType === 'claim' ? 'claimId' : 'eventId'
        ];
        if (replacementId) patchedIds.add(String(replacementId));
      }
    }
    if (targetType === 'projection' && patch?.scope === 'period') {
      const selector = patch?.selector && typeof patch.selector === 'object'
        ? patch.selector
        : {
            projectionType: patch?.before?.projectionType,
            periodKey: patch?.before?.period?.key,
          };
      if (selector.projectionType && selector.periodKey) {
        metadata.patchedProjectionPeriods.add(
          `${selector.projectionType}\0${selector.periodKey}`,
        );
      }
    }
  }
  return metadata;
}

module.exports = {
  EVENT_CLAIM_FIELDS,
  addDependency,
  buildResolvedStateMetadata,
  collectStrings,
  projectionSupportIds,
  resolveSemanticState,
};

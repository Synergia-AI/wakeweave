// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const {
  stableHash,
  parseIso,
} = require('./semantic-packet.js');
const {
  canonicalizeReadableEntityNames,
  canonicalizeOwnerNarration,
} = require('./semantic-claim-normalization.js');
const {
  normalizeMemoryPolicy,
} = require('../../core/config/memory-policy.js');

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

const IMPORTANCE_DIMENSIONS = Object.freeze([
  'explicitUserSignal',
  'commitmentOrBoundary',
  'identityOrRelationshipChange',
  'consequenceAndRepair',
  'persistence',
  'noveltyOrCorrection',
  'futureRetrievalValue',
  'emotionalImpact',
]);

function claimIdsFromEventCandidate(candidate, field, refToClaimId) {
  return (Array.isArray(candidate[field]) ? candidate[field] : [])
    .map((ref) => refToClaimId.get(String(ref)))
    .filter(Boolean);
}

function deterministicImportance(event, claimsById, memoryPolicy = {}) {
  const policy = normalizeMemoryPolicy(memoryPolicy);
  const allClaimIds = [...new Set(EVENT_CLAIM_FIELDS.flatMap((field) => event[field]))];
  const claims = allClaimIds.map((id) => claimsById.get(id)).filter(Boolean);
  const rationale = new Set();
  const hardPreserveReasons = new Set();
  const dimensions = Object.fromEntries(IMPORTANCE_DIMENSIONS.map((name) => [name, 0]));
  const mark = (dimension, value, matchingClaims, reason = null) => {
    if (!matchingClaims.length) return;
    dimensions[dimension] = Math.max(dimensions[dimension], Math.min(2, value));
    matchingClaims.forEach((claim) => rationale.add(claim.claimId));
    if (reason) hardPreserveReasons.add(reason);
  };

  const explicitSignal = claims.filter((claim) => (
    claim.speakerEntityId === policy.owner.entityId
    && /记住|很重要|别忘|以后|长期|永远|必须/.test(
      `${claim.content}\n${claim.objectLiteral || ''}`,
    )
  ));
  mark('explicitUserSignal', 2, explicitSignal, explicitSignal.length ? 'explicit_user_signal' : null);
  const commitments = claims.filter((claim) => ['commitment', 'boundary'].includes(claim.kind));
  mark('commitmentOrBoundary', 2, commitments, commitments.length ? 'commitment_or_boundary' : null);
  const identity = claims.filter((claim) => ['identity', 'address'].includes(claim.kind));
  mark(
    'identityOrRelationshipChange',
    2,
    identity,
    identity.length ? 'identity_or_address' : null,
  );
  const consequence = [
    ...event.consequenceClaimIds,
    ...event.laterActionClaimIds,
    ...event.repairClaimIds,
  ].map((id) => claimsById.get(id)).filter(Boolean);
  mark('consequenceAndRepair', consequence.length > 1 ? 2 : 1, consequence);
  const corrections = claims.filter((claim) => (
    claim.kind === 'correction' || claim.supersedesClaimIds.length > 0
  ));
  mark('noveltyOrCorrection', 2, corrections, corrections.length ? 'correction' : null);
  const retrieval = claims.filter((claim) => (
    claim.hardPreserve
    || ['preference', 'commitment', 'boundary', 'identity', 'address', 'correction'].includes(claim.kind)
  ));
  mark('futureRetrievalValue', retrieval.some((claim) => claim.hardPreserve) ? 2 : 1, retrieval);
  const emotions = claims.filter((claim) => claim.kind === 'emotion');
  mark('emotionalImpact', emotions.length > 1 ? 2 : 1, emotions);
  if (event.unresolvedClaimIds.length) {
    const unresolved = event.unresolvedClaimIds.map((id) => claimsById.get(id)).filter(Boolean);
    mark('persistence', 1, unresolved, 'unresolved');
  }
  const score = IMPORTANCE_DIMENSIONS.reduce(
    (sum, dimension) => sum + dimensions[dimension],
    0,
  );
  return {
    ...dimensions,
    score,
    rationaleClaimIds: [...rationale],
    hardPreserveReasons: [...hardPreserveReasons],
  };
}

function normalizeEventCandidate(candidate, {
  packet,
  refToClaimId,
  claimsById,
  memoryPolicy,
  entities,
  index,
}) {
  const event = {
    eventId: '',
    title: canonicalizeOwnerNarration(
      canonicalizeReadableEntityNames(
        candidate.title || `已核验事件 ${index + 1}`,
        entities,
      ),
      {
        entityIds: candidate.participantEntityIds,
        memoryPolicy,
        entities,
      },
    ),
    occurredFrom: parseIso(candidate.occurredFrom || packet.occurredFrom, 'event.occurredFrom'),
    occurredTo: parseIso(candidate.occurredTo || packet.occurredTo, 'event.occurredTo'),
    participantEntityIds: Array.isArray(candidate.participantEntityIds)
      ? [...new Set(candidate.participantEntityIds.map(String))]
      : [],
    relationEdges: [],
    importance: null,
    status: 'pending',
  };
  for (const field of EVENT_CLAIM_FIELDS) {
    const requestedRefs = Array.isArray(candidate[field]) ? candidate[field].map(String) : [];
    const missingRefs = requestedRefs.filter((ref) => !refToClaimId.has(ref));
    if (missingRefs.length) {
      throw new Error(`${field} 引用了未通过 claim：${missingRefs.join(', ')}`);
    }
    event[field] = claimIdsFromEventCandidate(candidate, field, refToClaimId);
  }
  event.relationEdges = (Array.isArray(candidate.relationEdges) ? candidate.relationEdges : [])
    .map((relation) => {
      const fromClaimId = refToClaimId.get(String(relation.fromClaimId || relation.fromClaimRef));
      const toClaimId = refToClaimId.get(String(relation.toClaimId || relation.toClaimRef));
      const evidenceClaimIds = (relation.evidenceClaimIds || relation.evidenceClaimRefs || [])
        .map((ref) => refToClaimId.get(String(ref)))
        .filter(Boolean);
      return {
        fromClaimId,
        toClaimId,
        type: String(relation.type || 'associated_with'),
        explicit: relation.explicit === true,
        evidenceClaimIds,
        status: relation.status || 'pending',
      };
    })
    .filter((relation) => relation.fromClaimId && relation.toClaimId);
  const referencedIds = [...new Set(EVENT_CLAIM_FIELDS.flatMap((field) => event[field]))];
  const referencedClaims = referencedIds.map((id) => claimsById.get(id)).filter(Boolean);
  event.status = referencedClaims.length > 0
    && referencedClaims.every((claim) => claim.verificationStatus === 'supported')
    ? 'accepted'
    : 'uncertain';
  for (const relation of event.relationEdges) {
    const relationClaims = [
      claimsById.get(relation.fromClaimId),
      claimsById.get(relation.toClaimId),
      ...relation.evidenceClaimIds.map((id) => claimsById.get(id)),
    ].filter(Boolean);
    if (
      relationClaims.every((claim) => claim.verificationStatus === 'supported')
      && (
        !['causes', 'motivates'].includes(relation.type)
        || (relation.explicit && relation.evidenceClaimIds.length > 0)
      )
    ) {
      relation.status = 'supported';
    } else {
      relation.status = 'insufficient';
      if (['causes', 'motivates'].includes(relation.type)) event.status = 'uncertain';
    }
  }
  event.eventId = `event:${stableHash({
    packetId: packet.packetId,
    title: event.title,
    claimIds: referencedIds,
    relations: event.relationEdges,
  })}`;
  event.importance = deterministicImportance(event, claimsById, memoryPolicy);
  return event;
}

module.exports = {
  EVENT_CLAIM_FIELDS,
  IMPORTANCE_DIMENSIONS,
  deterministicImportance,
  normalizeEventCandidate,
};

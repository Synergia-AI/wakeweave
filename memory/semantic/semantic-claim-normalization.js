// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const {
  stableHash,
  parseIso,
} = require('./semantic-packet.js');
const {
  codePoints,
} = require('./semantic-memory-validators.js');
const {
  normalizeMemoryPolicy,
} = require('../../core/config/memory-policy.js');

const NAMING_PREDICATES = new Set([
  'addresses_as',
  'uses_nickname_for',
  'renamed_to',
  'requests_address_as',
  'accepts_request',
  'rejects_request',
  'corrects',
]);

function escapeRegExp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function canonicalizeReadableEntityNames(value, entities = []) {
  let text = String(value || '');
  const replacements = [];
  for (const entity of entities || []) {
    const canonical = String(entity?.canonicalDisplayName || entity?.entityId || '').trim();
    if (!canonical) continue;
    for (const alias of [
      entity?.entityId,
      ...(entity?.botDisplayNames || []),
    ]) {
      const source = String(alias || '').trim();
      if (source && source !== canonical) replacements.push([source, canonical]);
    }
  }
  replacements.sort((left, right) => right[0].length - left[0].length);
  for (const [source, canonical] of replacements) {
    text = text.replace(new RegExp(escapeRegExp(source), 'giu'), canonical);
  }
  return text;
}

function canonicalizeOwnerNarration(value, {
  entityIds = [],
  predicate = null,
  memoryPolicy = {},
  entities = [],
} = {}) {
  const policy = normalizeMemoryPolicy(memoryPolicy);
  const ids = new Set((entityIds || []).map(String).filter(Boolean));
  if (
    !ids.has(policy.owner.entityId)
    || NAMING_PREDICATES.has(String(predicate || ''))
  ) {
    return String(value || '');
  }
  let text = String(value || '');
  for (const disallowedName of policy.owner.semanticDisallowedDisplayNames) {
    const belongsToOtherEntity = (entities || []).some((entity) => (
      entity?.entityId
      && entity.entityId !== policy.owner.entityId
      && ids.has(String(entity.entityId))
      && [
        entity.canonicalDisplayName,
        ...(entity.aliasDisplayNames || []),
        ...(entity.botDisplayNames || []),
      ].map(String).includes(disallowedName)
    ));
    if (belongsToOtherEntity) continue;
    text = text.replace(
      new RegExp(escapeRegExp(disallowedName), 'gu'),
      policy.owner.displayName,
    );
  }
  return text;
}

function codePointIndexOf(text, quote) {
  const textPoints = codePoints(text);
  const quotePoints = codePoints(quote);
  if (quotePoints.length === 0) return [];
  const matches = [];
  outer:
  for (let start = 0; start <= textPoints.length - quotePoints.length; start += 1) {
    for (let offset = 0; offset < quotePoints.length; offset += 1) {
      if (textPoints[start + offset] !== quotePoints[offset]) continue outer;
    }
    matches.push(start);
  }
  return matches;
}

function normalizeEvidence(candidateEvidence, rawById) {
  if (!candidateEvidence || typeof candidateEvidence !== 'object') {
    throw new Error('claim evidence 不是对象');
  }
  const messageId = String(candidateEvidence.messageId || '');
  const source = rawById.get(messageId);
  if (!source) throw new Error(`claim evidence source 不存在：${messageId}`);
  const quote = String(candidateEvidence.quote ?? '');
  if (!quote) throw new Error(`claim evidence quote 为空：${messageId}`);
  const matches = codePointIndexOf(source.text, quote);
  let start = Number(candidateEvidence.start);
  let end = Number(candidateEvidence.end);
  if (
    Number.isInteger(start)
    && Number.isInteger(end)
    && codePoints(source.text).slice(start, end).join('') === quote
  ) {
    // The model-supplied offsets are accepted only after exact deterministic proof.
  } else if (matches.length === 1) {
    [start] = matches;
    end = start + codePoints(quote).length;
  } else if (matches.length === 0) {
    // 带上模型实际给出的 quote 片段：排障时需要比对模型改写了什么（省略号、
    // 全半角、增删空白），只有 messageId 的话每个案例都得盲猜。截断防日志爆炸。
    const error = new Error(`claim evidence quote 不在 raw source：${messageId}`);
    error.details = {
      messageId,
      quoteHead: quote.slice(0, 200),
      quoteLength: quote.length,
      sourceTextSha256: source.textSha256 || null,
    };
    throw error;
  } else {
    throw new Error(`claim evidence quote 在 raw source 中不唯一：${messageId}`);
  }
  return {
    messageId,
    offsetUnit: 'unicode_code_point',
    start,
    end,
    quote,
    textSha256: source.textSha256,
    role: candidateEvidence.role ? String(candidateEvidence.role) : undefined,
  };
}

function candidateReference(candidate, index) {
  return String(candidate.localId || candidate.claimRef || candidate.claimId || `candidate-${index}`);
}

function normalizeClaimCandidate(candidate, {
  packet,
  rawById,
  now,
  extractorModel,
  extractorPromptVersion,
  memoryPolicy,
  entities,
  index,
}) {
  const evidence = (candidate.evidence || []).map(
    (item) => normalizeEvidence(item, rawById),
  );
  const tuple = {
    kind: candidate.kind,
    speakerEntityId: candidate.speakerEntityId ?? null,
    subjectEntityId: candidate.subjectEntityId ?? null,
    predicate: candidate.predicate,
    objectEntityId: candidate.objectEntityId ?? null,
    objectLiteral: candidate.objectLiteral ?? null,
    targetEntityId: candidate.targetEntityId ?? null,
    polarity: candidate.polarity || 'positive',
    modality: candidate.modality || 'asserted',
    temporalQualifier: candidate.temporalQualifier ?? null,
    numericQualifiers: Array.isArray(candidate.numericQualifiers)
      ? candidate.numericQualifiers.map(String)
      : [],
  };
  const claimId = `claim:${stableHash({
    packetId: packet.packetId,
    tuple,
    evidence: evidence.map((item) => [item.messageId, item.start, item.end]),
  })}`;
  return {
    claimId,
    kind: tuple.kind,
    observedAt: parseIso(
      candidate.observedAt || rawById.get(evidence[0]?.messageId)?.sentAt || packet.occurredFrom,
      `claims[${index}].observedAt`,
    ),
    speakerEntityId: tuple.speakerEntityId,
    subjectEntityId: tuple.subjectEntityId,
    predicate: String(tuple.predicate || ''),
    objectEntityId: tuple.objectEntityId,
    objectLiteral: tuple.objectLiteral == null ? null : String(tuple.objectLiteral),
    targetEntityId: tuple.targetEntityId,
    polarity: tuple.polarity,
    modality: tuple.modality,
    temporalQualifier: tuple.temporalQualifier == null
      ? null
      : String(tuple.temporalQualifier),
    numericQualifiers: tuple.numericQualifiers,
    content: canonicalizeOwnerNarration(
      canonicalizeReadableEntityNames(candidate.content, entities),
      {
        predicate: tuple.predicate,
        entityIds: [
          candidate.speakerEntityId,
          tuple.subjectEntityId,
          tuple.objectEntityId,
          tuple.targetEntityId,
        ],
        memoryPolicy,
        entities,
      },
    ),
    epistemicStatus: candidate.epistemicStatus || 'explicit',
    evidence,
    verificationStatus: 'pending',
    verifierNotes: [],
    verifierVerdicts: [],
    extractorModel: String(candidate.extractorModel || extractorModel || 'unknown'),
    extractorPromptVersion: String(
      candidate.extractorPromptVersion || extractorPromptVersion || 'unknown',
    ),
    createdAt: now,
    supersedesClaimIds: Array.isArray(candidate.supersedesClaimIds)
      ? candidate.supersedesClaimIds.map(String)
      : [],
    hardPreserve: candidate.hardPreserve === true,
  };
}

module.exports = {
  canonicalizeReadableEntityNames,
  canonicalizeOwnerNarration,
  codePointIndexOf,
  normalizeEvidence,
  candidateReference,
  normalizeClaimCandidate,
};

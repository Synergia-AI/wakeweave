// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const {
  PIPELINE_VERSION,
  canonicalizeRawSenderEntities,
} = require('./semantic-packet.js');
const {
  normalizeEvidence,
} = require('./semantic-claim-normalization.js');
const {
  isHighRiskClaim,
} = require('./semantic-memory-validators.js');

function requiredVerifierFields(claim) {
  const fields = new Set(['predicate', 'polarity', 'modality']);
  if (claim.speakerEntityId) fields.add('speaker');
  if (claim.subjectEntityId) fields.add('subject');
  if (claim.objectEntityId || claim.objectLiteral != null) fields.add('object');
  if (claim.targetEntityId) fields.add('target');
  if (claim.temporalQualifier) fields.add('time');
  if (claim.numericQualifiers.length) fields.add('number');
  if (['causes', 'motivates'].includes(claim.predicate)) fields.add('causality');
  if (claim.kind === 'emotion') fields.add('emotion');
  return [...fields];
}

function normalizeVerifierResult(result, verifierName) {
  const verdicts = Array.isArray(result) ? result : result?.verdicts;
  if (!Array.isArray(verdicts)) {
    throw new Error(`${verifierName} 没有返回 verdicts 数组`);
  }
  return verdicts.map((verdict) => ({
    field: String(verdict.field || ''),
    verdict: String(verdict.verdict || ''),
    reason: String(verdict.reason || ''),
    evidence: Array.isArray(verdict.evidence) ? verdict.evidence : [],
    verifier: verifierName,
  }));
}

function validateVerifierEvidence(verdicts, packet) {
  const rawById = new Map(
    packet.rawMessages.map((message) => [String(message.messageId), message]),
  );
  return verdicts.map((verdict) => {
    if (verdict.verdict !== 'supported') return verdict;
    try {
      if (!Array.isArray(verdict.evidence) || verdict.evidence.length === 0) {
        throw new Error(`${verdict.verifier}:${verdict.field} supported 但没有 evidence`);
      }
      return {
        ...verdict,
        evidence: verdict.evidence.map((evidence) => normalizeEvidence(evidence, rawById)),
      };
    } catch (error) {
      return {
        ...verdict,
        verdict: 'insufficient',
        reason: `supported evidence invalid: ${diagnosticError(error)}`,
        evidence: [],
        evidenceValidationError: String(error.message || error),
      };
    }
  });
}

function deterministicSourceVerdicts(claim, packet) {
  const rawById = new Map(
    packet.rawMessages.map((message) => [String(message.messageId), message]),
  );
  const directEvidence = (claim.evidence || []).filter(
    (evidence) => evidence.role !== 'quoted_statement',
  );
  const verdicts = [];
  if (
    claim.speakerEntityId
    && directEvidence.length > 0
    && directEvidence.every((evidence) => (
      String(rawById.get(String(evidence.messageId))?.senderEntityId || '')
      === String(claim.speakerEntityId)
    ))
  ) {
    verdicts.push({
      field: 'speaker',
      verdict: 'supported',
      reason: 'trusted raw message senderEntityId matches the claim speaker',
      evidence: directEvidence,
      verifier: 'source-envelope',
    });
  }
  if (
    claim.objectEntityId
    && claim.targetEntityId
    && String(claim.objectEntityId) === String(claim.targetEntityId)
  ) {
    verdicts.push({
      field: 'object',
      verdict: 'insufficient',
      reason: 'objectEntityId and targetEntityId collapse distinct proposition roles',
      evidence: claim.evidence || [],
      verifier: 'structural-role-gate',
    });
  }
  return verdicts;
}

function verdictMap(verdicts) {
  const map = new Map();
  for (const verdict of verdicts) {
    if (!['supported', 'contradicted', 'insufficient'].includes(verdict.verdict)) continue;
    map.set(verdict.field, verdict);
  }
  return map;
}

function resolveVerificationStatus(
  claim,
  primaryVerdicts,
  secondaryVerdicts = null,
  deterministicVerdicts = [],
) {
  const required = requiredVerifierFields(claim);
  const primary = verdictMap(primaryVerdicts);
  const secondary = secondaryVerdicts ? verdictMap(secondaryVerdicts) : null;
  const deterministic = verdictMap(deterministicVerdicts);
  const missing = [];
  for (const field of required) {
    const first = primary.get(field);
    const second = secondary?.get(field);
    const source = deterministic.get(field);
    if (source?.verdict === 'contradicted') {
      return { status: 'contradicted', missing: [], required };
    }
    if (source?.verdict === 'supported') continue;
    if (source?.verdict === 'insufficient') {
      missing.push(`deterministic:${field}`);
      continue;
    }
    if (first?.verdict === 'contradicted' || second?.verdict === 'contradicted') {
      return { status: 'contradicted', missing: [], required };
    }
    if (!first || first.verdict !== 'supported') missing.push(`primary:${field}`);
    if (secondary && (!second || second.verdict !== 'supported')) {
      missing.push(`secondary:${field}`);
    }
  }
  return {
    status: missing.length ? 'insufficient' : 'supported',
    missing,
    required,
  };
}

async function verifyPacketClaim({ sourceEntities, entities, verify, verifyHighRisk, requireSecondaryHighRisk }, claim, packet) {
  const modelRawMessages = canonicalizeRawSenderEntities(
    packet.rawMessages,
    sourceEntities,
    entities,
  );
  const context = {
    pipelineVersion: PIPELINE_VERSION,
    packetId: packet.packetId,
    entities: entities,
    rawMessages: modelRawMessages,
    claim: { ...claim, verificationStatus: 'pending' },
    requiredFields: requiredVerifierFields(claim),
  };
  let primaryVerdicts;
  let secondaryVerdicts = null;
  const notes = [];
  const runVerifier = async (verifier, verifierName) => {
    const verifyOnce = async (verificationRepair = null) => {
      const payload = verificationRepair
        ? { ...context, verificationRepair }
        : context;
      return validateVerifierEvidence(
        normalizeVerifierResult(await verifier(payload), verifierName),
        packet,
      );
    };
    let verdicts = await verifyOnce();
    const invalid = verdicts.filter((verdict) => verdict.evidenceValidationError);
    if (invalid.length === 0) return verdicts;
    notes.push(
      `${verifierName} verifier evidence repair requested: `
      + invalid.map((verdict) => verdict.field).join(', '),
    );
    verdicts = await verifyOnce({
      reason: 'invalid_exact_quote',
      fields: invalid.map((verdict) => verdict.field),
    });
    return verdicts;
  };
  try {
    primaryVerdicts = await runVerifier(verify, 'primary');
  } catch (error) {
    if (error?.code === 'HELPER_QUOTA_WAIT') throw error;
    primaryVerdicts = context.requiredFields.map((field) => ({
      field,
      verdict: 'insufficient',
      reason: `primary verifier unavailable: ${diagnosticError(error)}`,
      evidence: [],
      verifier: 'primary',
    }));
    notes.push(`primary verifier unavailable: ${diagnosticError(error)}`);
  }
  if (isHighRiskClaim(claim)) {
    if (typeof verifyHighRisk === 'function') {
      try {
        secondaryVerdicts = await runVerifier(verifyHighRisk, 'secondary');
      } catch (error) {
        if (error?.code === 'HELPER_QUOTA_WAIT') throw error;
        secondaryVerdicts = context.requiredFields.map((field) => ({
          field,
          verdict: 'insufficient',
          reason: `secondary verifier unavailable: ${diagnosticError(error)}`,
          evidence: [],
          verifier: 'secondary',
        }));
        notes.push(`secondary verifier unavailable: ${diagnosticError(error)}`);
      }
    } else if (requireSecondaryHighRisk) {
      secondaryVerdicts = context.requiredFields.map((field) => ({
        field,
        verdict: 'insufficient',
        reason: 'secondary verifier is required for high-risk claim',
        evidence: [],
        verifier: 'secondary',
      }));
      notes.push('secondary verifier missing for high-risk claim');
    }
  }
  const deterministicVerdicts = deterministicSourceVerdicts(claim, packet);
  const resolution = resolveVerificationStatus(
    claim,
    primaryVerdicts,
    secondaryVerdicts,
    deterministicVerdicts,
  );
  if (resolution.missing.length) {
    notes.push(`unsupported required slots: ${resolution.missing.join(', ')}`);
  }
  return {
    ...claim,
    verificationStatus: resolution.status,
    verifierNotes: notes,
    verifierVerdicts: [
      ...deterministicVerdicts,
      ...primaryVerdicts,
      ...(secondaryVerdicts || []),
    ],
  };
}

module.exports = {
  requiredVerifierFields,
  normalizeVerifierResult,
  validateVerifierEvidence,
  deterministicSourceVerdicts,
  resolveVerificationStatus,
  verifyPacketClaim,
};

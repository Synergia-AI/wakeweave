// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const {
  deterministicSourceVerdicts,
  normalizeVerifierResult,
  requiredVerifierFields,
} = require('./semantic-memory-pipeline.js');

const DEFAULT_MAX_CLAIMS = 4;
const DEFAULT_MAX_VERDICT_FIELDS = 20;

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

function verifierClaimBody(claim) {
  const {
    verifierNotes: _verifierNotes,
    verifierVerdicts: _verifierVerdicts,
    ...body
  } = claim;
  return { ...body, verificationStatus: 'pending' };
}

function createVerificationItems(claims, packet) {
  const refs = new Set();
  return (claims || []).map((claim, index) => {
    const claimRef = String(claim?.claimId || `claim-${index}`);
    if (!claimRef || refs.has(claimRef)) {
      throw new Error(`batch verifier claimRef 缺失或重复: ${claimRef || '<empty>'}`);
    }
    refs.add(claimRef);
    const deterministicVerdicts = deterministicSourceVerdicts(claim, packet);
    const deterministicSupported = new Set(
      deterministicVerdicts
        .filter((verdict) => verdict.verdict === 'supported')
        .map((verdict) => verdict.field),
    );
    return {
      claimRef,
      claim,
      modelClaim: verifierClaimBody(claim),
      evidenceCatalog: (claim.evidence || []).map((evidence, evidenceIndex) => ({
        evidenceRef: `${claimRef}:e${evidenceIndex}`,
        messageId: evidence.messageId,
        quote: evidence.quote,
      })),
      requiredFields: requiredVerifierFields(claim)
        .filter((field) => !deterministicSupported.has(field)),
      deterministicVerdicts,
    };
  });
}

function packVerificationItems(items, {
  maxClaims = DEFAULT_MAX_CLAIMS,
  maxVerdictFields = DEFAULT_MAX_VERDICT_FIELDS,
} = {}) {
  const claimLimit = positiveInteger(maxClaims, DEFAULT_MAX_CLAIMS);
  const fieldLimit = positiveInteger(maxVerdictFields, DEFAULT_MAX_VERDICT_FIELDS);
  const batches = [];
  let current = [];
  let currentFields = 0;
  for (const item of items || []) {
    const fieldCount = Math.max(1, item.requiredFields.length);
    if (
      current.length > 0
      && (current.length >= claimLimit || currentFields + fieldCount > fieldLimit)
    ) {
      batches.push(current);
      current = [];
      currentFields = 0;
    }
    current.push(item);
    currentFields += fieldCount;
  }
  if (current.length) batches.push(current);
  return batches;
}

function assertExactVerdictFields(verdicts, requiredFields, claimRef, verifierName) {
  const expected = new Set(requiredFields);
  const seen = new Set();
  for (const verdict of verdicts) {
    if (!['supported', 'contradicted', 'insufficient'].includes(verdict.verdict)) {
      throw new Error(
        `${verifierName}:${claimRef}:${verdict.field || '<empty>'} 返回非法 verdict ${verdict.verdict || '<empty>'}`,
      );
    }
    if (!expected.has(verdict.field)) {
      throw new Error(`${verifierName}:${claimRef} 返回额外 field ${verdict.field || '<empty>'}`);
    }
    if (seen.has(verdict.field)) {
      throw new Error(`${verifierName}:${claimRef} 重复返回 field ${verdict.field}`);
    }
    seen.add(verdict.field);
  }
  const missing = requiredFields.filter((field) => !seen.has(field));
  if (missing.length) {
    throw new Error(`${verifierName}:${claimRef} 缺少 field ${missing.join(', ')}`);
  }
}

function inspectBatchVerifierResult(result, items, verifierName) {
  if (!result || !Array.isArray(result.results)) {
    throw new Error(`${verifierName} 没有返回 results 数组`);
  }
  const expected = new Map(items.map((item) => [item.claimRef, item]));
  const entries = new Map();
  const duplicateRefs = new Set();
  for (const entry of result.results) {
    const claimRef = String(entry?.claimRef || '');
    if (!expected.has(claimRef)) {
      throw new Error(`${verifierName} 返回额外 claimRef ${claimRef || '<empty>'}`);
    }
    if (entries.has(claimRef)) duplicateRefs.add(claimRef);
    else entries.set(claimRef, entry);
  }
  const valid = new Map();
  const invalid = new Map();
  for (const item of items) {
    if (duplicateRefs.has(item.claimRef)) {
      invalid.set(item.claimRef, new Error(`${verifierName} 重复返回 claimRef ${item.claimRef}`));
      continue;
    }
    const entry = entries.get(item.claimRef);
    if (!entry) {
      invalid.set(item.claimRef, new Error(`${verifierName} 缺少 claimRef ${item.claimRef}`));
      continue;
    }
    try {
      const evidenceByRef = new Map(
        item.evidenceCatalog.map((evidence) => [evidence.evidenceRef, evidence]),
      );
      const verdicts = normalizeVerifierResult(entry, verifierName).map((verdict) => ({
        ...verdict,
        evidence: verdict.evidence.map((evidence) => {
          const evidenceRef = String(evidence?.evidenceRef || '');
          if (!evidenceRef) return evidence;
          const catalogEvidence = evidenceByRef.get(evidenceRef);
          if (!catalogEvidence) {
            throw new Error(
              `${verifierName}:${item.claimRef}:${verdict.field} 返回未知 evidenceRef ${evidenceRef}`,
            );
          }
          return catalogEvidence;
        }),
      }));
      assertExactVerdictFields(
        verdicts,
        item.requiredFields,
        item.claimRef,
        verifierName,
      );
      valid.set(item.claimRef, verdicts);
    } catch (error) {
      invalid.set(item.claimRef, error);
    }
  }
  return { valid, invalid };
}

function verifierPayload(common, items, verificationRepair = null) {
  return {
    ...common,
    claims: items.map((item) => ({
      claimRef: item.claimRef,
      claim: item.modelClaim,
      requiredFields: item.requiredFields,
      evidenceCatalog: item.evidenceCatalog,
    })),
    ...(verificationRepair ? { verificationRepair } : {}),
  };
}

function insufficientVerdicts(item, verifierName, reason) {
  return item.requiredFields.map((field) => ({
    field,
    verdict: 'insufficient',
    reason,
    evidence: [],
    verifier: verifierName,
  }));
}

function replaceVerdicts(original, replacements) {
  const replacementByField = new Map(replacements.map((verdict) => [verdict.field, verdict]));
  return original.map((verdict) => replacementByField.get(verdict.field) || verdict);
}

module.exports = {
  DEFAULT_MAX_CLAIMS,
  DEFAULT_MAX_VERDICT_FIELDS,
  createVerificationItems,
  packVerificationItems,
  assertExactVerdictFields,
  inspectBatchVerifierResult,
  verifierPayload,
  insufficientVerdicts,
  replaceVerdicts,
};

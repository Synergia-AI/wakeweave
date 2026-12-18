// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const {
  normalizeVerifierResult,
  validateVerifierEvidence,
} = require('./semantic-memory-pipeline.js');
const {
  assertExactVerdictFields,
  inspectBatchVerifierResult,
  verifierPayload,
  insufficientVerdicts,
  replaceVerdicts,
  packVerificationItems,
} = require('./semantic-verdict-batch-contract.js');

function addNote(notesByRef, claimRef, note) {
  const notes = notesByRef.get(claimRef) || [];
  notes.push(String(note));
  notesByRef.set(claimRef, notes);
}

async function runSingleVerifier({
  item,
  common,
  packet,
  verifier,
  verifierName,
  metrics,
  notesByRef,
  metric = 'singleFallbackCalls',
}) {
  if (typeof verifier !== 'function') {
    const reason = `${verifierName} verifier unavailable`;
    addNote(notesByRef, item.claimRef, reason);
    return insufficientVerdicts(item, verifierName, reason);
  }
  const verifyOnce = async (verificationRepair = null) => {
    const payload = {
      ...common,
      claim: item.modelClaim,
      requiredFields: item.requiredFields,
      ...(verificationRepair ? { verificationRepair } : {}),
    };
    const verdicts = normalizeVerifierResult(await verifier(payload), verifierName);
    assertExactVerdictFields(verdicts, item.requiredFields, item.claimRef, verifierName);
    return validateVerifierEvidence(verdicts, packet);
  };
  try {
    metrics[metric] += 1;
    let verdicts = await verifyOnce();
    const invalid = verdicts.filter((verdict) => verdict.evidenceValidationError);
    if (!invalid.length) return verdicts;
    metrics.singleRepairCalls += 1;
    addNote(
      notesByRef,
      item.claimRef,
      `${verifierName} single evidence repair: ${invalid.map((verdict) => verdict.field).join(', ')}`,
    );
    verdicts = await verifyOnce({
      reason: 'invalid_exact_quote',
      fields: invalid.map((verdict) => verdict.field),
    });
    return verdicts;
  } catch (error) {
    if (error?.code === 'HELPER_QUOTA_WAIT') throw error;
    const reason = `${verifierName} verifier unavailable: ${diagnosticError(error)}`;
    addNote(notesByRef, item.claimRef, reason);
    return insufficientVerdicts(item, verifierName, reason);
  }
}

async function runBatchOnce({
  items,
  common,
  packet,
  batchVerifier,
  singleVerifier,
  verifierName,
  metrics,
  notesByRef,
}) {
  metrics.batchCalls += 1;
  const result = await batchVerifier(verifierPayload(common, items));
  const inspected = inspectBatchVerifierResult(result, items, verifierName);
  const verdictsByRef = new Map();
  const fallbackItems = [];
  for (const item of items) {
    const structuralError = inspected.invalid.get(item.claimRef);
    if (structuralError) {
      addNote(notesByRef, item.claimRef, `batch contract fallback: ${structuralError.message}`);
      fallbackItems.push(item);
      continue;
    }
    verdictsByRef.set(
      item.claimRef,
      validateVerifierEvidence(inspected.valid.get(item.claimRef), packet),
    );
  }

  const repairItems = [];
  const repairFieldsByRef = new Map();
  for (const item of items) {
    const verdicts = verdictsByRef.get(item.claimRef);
    if (!verdicts) continue;
    const fields = verdicts
      .filter((verdict) => verdict.evidenceValidationError)
      .map((verdict) => verdict.field);
    if (!fields.length) continue;
    repairFieldsByRef.set(item.claimRef, fields);
    repairItems.push({ ...item, requiredFields: fields });
  }

  if (repairItems.length) {
    metrics.batchCalls += 1;
    metrics.repairBatchCalls += 1;
    try {
      const repaired = inspectBatchVerifierResult(
        await batchVerifier(verifierPayload(common, repairItems, {
          reason: 'invalid_exact_quote',
          claims: repairItems.map((item) => ({
            claimRef: item.claimRef,
            fields: item.requiredFields,
          })),
        })),
        repairItems,
        verifierName,
      );
      for (const item of repairItems) {
        const structuralError = repaired.invalid.get(item.claimRef);
        if (structuralError) {
          addNote(notesByRef, item.claimRef, `batch repair fallback: ${structuralError.message}`);
          fallbackItems.push(items.find((candidate) => candidate.claimRef === item.claimRef));
          continue;
        }
        const repairedVerdicts = validateVerifierEvidence(
          repaired.valid.get(item.claimRef),
          packet,
        );
        if (repairedVerdicts.some((verdict) => verdict.evidenceValidationError)) {
          addNote(notesByRef, item.claimRef, 'batch repair still contained invalid exact quote');
          fallbackItems.push(items.find((candidate) => candidate.claimRef === item.claimRef));
          continue;
        }
        verdictsByRef.set(
          item.claimRef,
          replaceVerdicts(verdictsByRef.get(item.claimRef), repairedVerdicts),
        );
      }
    } catch (error) {
      if (error?.code === 'HELPER_QUOTA_WAIT') throw error;
      for (const item of repairItems) {
        addNote(notesByRef, item.claimRef, `batch repair request failed: ${diagnosticError(error)}`);
        fallbackItems.push(items.find((candidate) => candidate.claimRef === item.claimRef));
      }
    }
  }

  for (const item of new Map(
    fallbackItems.filter(Boolean).map((candidate) => [candidate.claimRef, candidate]),
  ).values()) {
    verdictsByRef.set(item.claimRef, await runSingleVerifier({
      item,
      common,
      packet,
      verifier: singleVerifier,
      verifierName,
      metrics,
      notesByRef,
    }));
  }
  return verdictsByRef;
}

async function runResilientBatch({
  items,
  common,
  packet,
  batchVerifier,
  singleVerifier,
  verifierName,
  metrics,
  notesByRef,
}) {
  if (typeof batchVerifier !== 'function') {
    const entries = [];
    for (const item of items) {
      entries.push([
        item.claimRef,
        await runSingleVerifier({
        item,
        common,
        packet,
        verifier: singleVerifier,
        verifierName,
        metrics,
        notesByRef,
      }),
      ]);
    }
    return new Map(entries);
  }
  try {
    return await runBatchOnce({
      items,
      common,
      packet,
      batchVerifier,
      singleVerifier,
      verifierName,
      metrics,
      notesByRef,
    });
  } catch (error) {
    if (error?.code === 'HELPER_QUOTA_WAIT') throw error;
    metrics.batchFailures += 1;
    for (const item of items) {
      addNote(notesByRef, item.claimRef, `batch request failed: ${diagnosticError(error)}`);
    }
    if (items.length === 1) {
      const item = items[0];
      return new Map([[
        item.claimRef,
        await runSingleVerifier({
          item,
          common,
          packet,
          verifier: singleVerifier,
          verifierName,
          metrics,
          notesByRef,
        }),
      ]]);
    }
    metrics.batchSplits += 1;
    const middle = Math.ceil(items.length / 2);
    const left = await runResilientBatch({
      items: items.slice(0, middle),
      common,
      packet,
      batchVerifier,
      singleVerifier,
      verifierName,
      metrics,
      notesByRef,
    });
    const right = await runResilientBatch({
      items: items.slice(middle),
      common,
      packet,
      batchVerifier,
      singleVerifier,
      verifierName,
      metrics,
      notesByRef,
    });
    return new Map([...left, ...right]);
  }
}

async function verifyItemBatches({
  items,
  common,
  packet,
  batchVerifier,
  singleVerifier,
  verifierName,
  metrics,
  notesByRef,
  maxClaims,
  maxVerdictFields,
}) {
  const verdictsByRef = new Map();
  for (const batch of packVerificationItems(items, { maxClaims, maxVerdictFields })) {
    const verified = await runResilientBatch({
      items: batch,
      common,
      packet,
      batchVerifier,
      singleVerifier,
      verifierName,
      metrics,
      notesByRef,
    });
    for (const [claimRef, verdicts] of verified) verdictsByRef.set(claimRef, verdicts);
  }
  return verdictsByRef;
}

module.exports = {
  runSingleVerifier,
  verifyItemBatches,
  addNote,
};

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { isHighRiskClaim } = require('./semantic-memory-validators.js');

const {
  PIPELINE_VERSION,
  resolveVerificationStatus,
} = require('./semantic-memory-pipeline.js');
const {
  classifyPropositionVerificationLane,
} = require('./semantic-memory-proposition-contract.js');
const {
  DEFAULT_MAX_CLAIMS,
  DEFAULT_MAX_VERDICT_FIELDS,
  createVerificationItems,
  packVerificationItems,
  assertExactVerdictFields,
  inspectBatchVerifierResult,
  insufficientVerdicts,
} = require('./semantic-verdict-batch-contract.js');
const {
  runSingleVerifier,
  verifyItemBatches,
  addNote,
} = require('./semantic-verdict-batch-execution.js');

function createMetrics(items) {
  return {
    claims: items.length,
    highRiskClaims: items.filter((item) => isHighRiskClaim(item.claim)).length,
    serialMinimumCalls: items.length
      + items.filter((item) => isHighRiskClaim(item.claim)).length,
    batchCalls: 0,
    repairBatchCalls: 0,
    batchFailures: 0,
    batchSplits: 0,
    singleFallbackCalls: 0,
    singleRepairCalls: 0,
    focusedSingleCalls: 0,
  };
}

function requiresFocusedPrimaryVerification(item, packet) {
  return classifyPropositionVerificationLane(item.claim, packet).lane === 'focused-single';
}

async function verifyClaimsInMicroBatches({
  claims,
  packet,
  entities = [],
  verifyBatch,
  verifySingle,
  verifyHighRiskBatch = null,
  verifyHighRiskSingle = null,
  requireSecondaryHighRisk = true,
  maxClaims = DEFAULT_MAX_CLAIMS,
  maxVerdictFields = DEFAULT_MAX_VERDICT_FIELDS,
} = {}) {
  if (!packet || !Array.isArray(packet.rawMessages)) {
    throw new Error('micro-batch verifier 缺少 raw packet');
  }
  const items = createVerificationItems(claims, packet);
  const metrics = createMetrics(items);
  const notesByRef = new Map();
  const laneByRef = new Map(items.map((item) => [
    item.claimRef,
    classifyPropositionVerificationLane(item.claim, packet),
  ]));
  metrics.focusedReasonCounts = {};
  for (const lane of laneByRef.values()) {
    if (lane.lane !== 'focused-single') continue;
    for (const reason of lane.reasons) {
      metrics.focusedReasonCounts[reason] = Number(metrics.focusedReasonCounts[reason] || 0) + 1;
    }
  }
  const common = {
    pipelineVersion: PIPELINE_VERSION,
    packetId: packet.packetId,
    entities,
    rawMessages: packet.rawMessages,
  };
  const primaryByRef = await verifyItemBatches({
    items: items.filter((item) => laneByRef.get(item.claimRef).lane === 'bounded-batch'),
    common,
    packet,
    batchVerifier: verifyBatch,
    singleVerifier: verifySingle,
    verifierName: 'primary',
    metrics,
    notesByRef,
    maxClaims,
    maxVerdictFields,
  });
  for (const item of items.filter(
    (candidate) => laneByRef.get(candidate.claimRef).lane === 'focused-single',
  )) {
    addNote(
      notesByRef,
      item.claimRef,
      `focused primary verification: ${laneByRef.get(item.claimRef).reasons.join(', ')}`,
    );
    primaryByRef.set(item.claimRef, await runSingleVerifier({
      item,
      common,
      packet,
      verifier: verifySingle,
      verifierName: 'primary',
      metrics,
      notesByRef,
      metric: 'focusedSingleCalls',
    }));
  }

  const highRiskItems = items.filter((item) => isHighRiskClaim(item.claim));
  let secondaryByRef = new Map();
  if (highRiskItems.length && (verifyHighRiskBatch || verifyHighRiskSingle)) {
    secondaryByRef = await verifyItemBatches({
      items: highRiskItems,
      common,
      packet,
      batchVerifier: verifyHighRiskBatch,
      singleVerifier: verifyHighRiskSingle,
      verifierName: 'secondary',
      metrics,
      notesByRef,
      maxClaims,
      maxVerdictFields,
    });
  } else if (highRiskItems.length && requireSecondaryHighRisk) {
    secondaryByRef = new Map(highRiskItems.map((item) => {
      const reason = 'secondary verifier is required for high-risk claim';
      addNote(notesByRef, item.claimRef, reason);
      return [item.claimRef, insufficientVerdicts(item, 'secondary', reason)];
    }));
  }

  const verifiedClaims = items.map((item) => {
    const primaryVerdicts = primaryByRef.get(item.claimRef)
      || insufficientVerdicts(item, 'primary', 'primary batch result missing');
    const secondaryVerdicts = isHighRiskClaim(item.claim)
      ? secondaryByRef.get(item.claimRef) || null
      : null;
    const resolution = resolveVerificationStatus(
      item.claim,
      primaryVerdicts,
      secondaryVerdicts,
      item.deterministicVerdicts,
    );
    const notes = notesByRef.get(item.claimRef) || [];
    if (resolution.missing.length) {
      notes.push(`unsupported required slots: ${resolution.missing.join(', ')}`);
    }
    return {
      ...item.claim,
      verificationStatus: resolution.status,
      verifierNotes: notes,
      verifierVerdicts: [
        ...item.deterministicVerdicts,
        ...primaryVerdicts,
        ...(secondaryVerdicts || []),
      ],
    };
  });
  return {
    claims: verifiedClaims,
    metrics: {
      ...metrics,
      effectiveCalls: metrics.batchCalls
        + metrics.focusedSingleCalls
        + metrics.singleFallbackCalls
        + metrics.singleRepairCalls,
    },
  };
}

module.exports = {
  DEFAULT_MAX_CLAIMS,
  DEFAULT_MAX_VERDICT_FIELDS,
  assertExactVerdictFields,
  createVerificationItems,
  inspectBatchVerifierResult,
  packVerificationItems,
  requiresFocusedPrimaryVerification,
  verifyClaimsInMicroBatches,
};

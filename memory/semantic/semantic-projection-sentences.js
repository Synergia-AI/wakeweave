// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const {
  EVENT_CLAIM_FIELDS,
  stableHash,
} = require('./semantic-memory-pipeline.js');
function unique(values) {
  return [...new Set((values || []).map(String).filter(Boolean))];
}

function sentencePunctuation(text) {
  const value = String(text || '').trim();
  if (!value) return '';
  return /[。！？.!?]$/u.test(value) ? value : `${value}。`;
}

function deterministicSentences(events, claimsById) {
  const sentences = [];
  const emittedClaims = new Set();
  for (const event of events) {
    for (const field of EVENT_CLAIM_FIELDS) {
      for (const claimId of event[field] || []) {
        if (emittedClaims.has(claimId)) continue;
        const claim = claimsById.get(claimId);
        if (!claim || claim.verificationStatus !== 'supported') continue;
        const text = sentencePunctuation(claim.content);
        if (!text) continue;
        emittedClaims.add(claimId);
        sentences.push({
          sentenceId: `sentence:${stableHash({
            eventId: event.eventId,
            claimId,
            text,
          })}`,
          text,
          supportClaimIds: [claimId],
          supportEventIds: [event.eventId],
          verificationStatus: 'supported',
          verificationMode: 'verified-claim-content',
          slot: field,
        });
      }
    }
  }
  return sentences;
}

function hardPreserveSentences({
  claims,
  selectedClaimIds,
  period,
}) {
  const sentences = [];
  for (const claim of claims) {
    if (
      claim.verificationStatus !== 'supported'
      || (claim.hardPreserve !== true && claim.humanAuthored !== true)
      || selectedClaimIds.has(claim.claimId)
    ) continue;
    const observedAt = new Date(claim.observedAt).getTime();
    if (
      period.startAt
      && (
        observedAt < new Date(period.startAt).getTime()
        || observedAt > new Date(period.endAt).getTime()
      )
    ) continue;
    const text = sentencePunctuation(claim.content);
    if (!text) continue;
    sentences.push({
      sentenceId: `sentence:${stableHash({ claimId: claim.claimId, text })}`,
      text,
      supportClaimIds: [claim.claimId],
      supportEventIds: [],
      verificationStatus: 'supported',
      verificationMode: claim.humanAuthored
        ? 'human-patch-claim'
        : 'verified-hard-preserve-claim',
      slot: claim.humanAuthored ? 'humanPatch' : 'hardPreserve',
    });
  }
  return sentences;
}

function normalizeRenderedSentence(candidate, {
  index,
  allowedClaimIds,
  allowedEventIds,
}) {
  const text = sentencePunctuation(candidate?.text);
  if (!text) throw new Error(`rendered sentence ${index} 为空`);
  const supportClaimIds = unique(candidate.supportClaimIds);
  const supportEventIds = unique(candidate.supportEventIds);
  if (supportClaimIds.length === 0 && supportEventIds.length === 0) {
    throw new Error(`rendered sentence ${index} 没有 support ids`);
  }
  for (const claimId of supportClaimIds) {
    if (!allowedClaimIds.has(claimId)) {
      throw new Error(`rendered sentence ${index} 引用了未选中的 claim ${claimId}`);
    }
  }
  for (const eventId of supportEventIds) {
    if (!allowedEventIds.has(eventId)) {
      throw new Error(`rendered sentence ${index} 引用了未选中的 event ${eventId}`);
    }
  }
  return {
    sentenceId: `sentence:${stableHash({
      text,
      supportClaimIds,
      supportEventIds,
    })}`,
    text,
    supportClaimIds,
    supportEventIds,
    verificationStatus: 'pending',
    verificationMode: 'semantic-sentence-verifier',
    slot: candidate.slot ? String(candidate.slot) : null,
  };
}

module.exports = { unique, deterministicSentences, hardPreserveSentences, normalizeRenderedSentence };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { randomUUID } = require('node:crypto');
const { sourceDigest, appendFsynced, readJsonl } = require('./memory-card-index-io');

function beginHubCandidateIntent(ports, input) {
  const previous = ports.latestCard(input.cardType, input.period.key);
  const intent = {
    type: 'hub-candidate-intent', id: randomUUID(), cardType: input.cardType,
    periodKey: input.period.key, afterVersion: Number(previous?.version || 0),
    sourceDigest: sourceDigest(input.sourceIds), policy: input.policy || null,
  };
  appendFsynced(ports.hubCandidateIntentsFile, intent);
  return intent;
}

function finishHubCandidateIntent(ports, intent) {
  appendFsynced(ports.hubCandidateIntentsFile, { type: 'hub-candidate-intent-done', id: intent.id });
}

function recoverPendingHubCandidates(ports) {
  const entries = readJsonl(ports.hubCandidateIntentsFile);
  const done = new Set(entries.filter((e) => e.type === 'hub-candidate-intent-done').map((e) => e.id));
  const pending = entries.filter((e) => e.type === 'hub-candidate-intent' && !done.has(e.id));
  if (!pending.length) return 0;
  const cards = readJsonl(ports.cardsFile);
  let recovered = 0;
  for (const intent of pending) {
    const card = cards.find((c) => c.type === 'memory-card' && c.cardType === intent.cardType
      && c.period?.key === intent.periodKey && Number(c.version) > intent.afterVersion
      && c.sourceDigest === intent.sourceDigest && (c.policy || null) === intent.policy);
    if (!card) continue;
    ports.appendHubCandidate(card);
    ports.finishHubCandidateIntent(intent);
    recovered++;
  }
  return recovered;
}

function appendCardWithHubCandidate(ports, input) {
  const intent = ports.beginHubCandidateIntent(input);
  const result = ports.appendCard(input);
  if (!result.duplicate) ports.appendHubCandidate(result.card);
  ports.finishHubCandidateIntent(intent);
  return result;
}

function appendHubCandidate(ports, card) {
  if (!card?.id || !card?.content) throw new Error('Hub candidate 缺少 card');
  const existing = new Set(readJsonl(ports.hubCandidatesFile).map((entry) => entry.cardId));
  if (existing.has(card.id)) return false;
  appendFsynced(ports.hubCandidatesFile, {
    type: 'hub-candidate',
    schema: 1,
    cardId: card.id,
    cardType: card.cardType,
    period: card.period,
    content: card.content,
    userAddressPolicy: card.userAddressPolicy || null,
    sourceIds: card.sourceIds,
    provenance: card.provenance,
    reviewStatus: 'candidate',
    createdAt: new Date().toISOString(),
  });
  return true;
}

module.exports = { beginHubCandidateIntent, finishHubCandidateIntent, recoverPendingHubCandidates,
  appendCardWithHubCandidate, appendHubCandidate };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const path = require('node:path');
const { createHash } = require('node:crypto');
const { normalizeIntent } = require('./heartbeat-publication');
const { HeartbeatPolicy } = require('../policy/heartbeat-policy');
const { effectiveGroupGate } = require('../policy/heartbeat-group-gate');
const { createPublicationCredentialGuard } = require('../policy/heartbeat-credentials');
const { loadClaimArtifact } = require('./heartbeat-telegram');

function deferredCurrent(plan) {
  if (plan?.publicationDeferred !== true || !Array.isArray(plan.causalIds) || !plan.causalIds.length
      || plan.causalIds.some(id => typeof id !== 'string' || !id)
      || !Array.isArray(plan.frozenIntents) || !Array.isArray(plan.effectIds)) throw new Error('publication_deferred_plan_invalid');
  const turnId = `foreground:${createHash('sha256').update(JSON.stringify(plan.causalIds)).digest('hex')}`;
  if (plan.turnId !== turnId) throw new Error('publication_deferred_causal_mismatch');
  const intents = plan.frozenIntents.map(candidate => {
    const intent = normalizeIntent(candidate);
    if (intent.source !== 'foreground' || intent.turnId !== turnId || intent.effectId !== candidate.effectId
        || intent.contentHash !== candidate.contentHash) throw new Error('publication_deferred_intent_invalid');
    return intent;
  });
  if (new Set(plan.effectIds).size !== intents.length || intents.some(intent => !plan.effectIds.includes(intent.effectId))) {
    throw new Error('publication_deferred_effects_invalid');
  }
  const current = intents.filter(intent => intent.current);
  if (current.length !== 1 || current[0].effectId !== plan.currentEffectId) throw new Error('publication_deferred_current_invalid');
  return current[0];
}

function resolveDeferredClaim(plan, effect, { config, baseDir, dynamicFile, ownerChatId }) {
  const policy = new HeartbeatPolicy({ ownerChatId, effectiveGroupGate: effectiveGroupGate(config, dynamicFile) });
  const credentials = createPublicationCredentialGuard({ sources: () => [config] });
  const target = policy.resolveTarget(effect.chatRef, 'foreground');
  credentials.reject(effect.text);
  for (const message of effect.messages || []) credentials.reject(message.text);
  const refs = effect.artifactRefs || [];
  const artifacts = refs.map(ref => {
    const matches = (plan.frozenArtifacts || []).filter(item => item.artifactRef === ref);
    if (matches.length !== 1) throw new Error('publication_deferred_artifact_missing');
    return structuredClone(matches[0]);
  });
  const claim = { effect, chatId: target.chatId,
    offFile: path.join(path.resolve(config.heartbeatDirectory || path.join(baseDir, '.heartbeat')), 'heartbeat.off'), artifacts };
  for (const descriptor of artifacts) {
    if (!Number.isSafeInteger(descriptor.bytes) || descriptor.bytes < 0 || descriptor.bytes > 50 * 1024 * 1024) {
      throw new Error('publication_deferred_artifact_invalid');
    }
    const snapshot = loadClaimArtifact(claim, descriptor);
    credentials.rejectBytes(snapshot.data); credentials.reject(descriptor.fileName);
  }
  return claim;
}
module.exports = { deferredCurrent, resolveDeferredClaim };

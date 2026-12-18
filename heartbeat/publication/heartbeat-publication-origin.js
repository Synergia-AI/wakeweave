// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { createHash } = require('node:crypto');
const { deferredCurrent } = require('./heartbeat-deferred');
const { captureForegroundOrigin } = require('../../core/durable/foreground-origin-capture');

function stablePlan(plan) {
  deferredCurrent({ ...plan, publicationDeferred: true });
  return structuredClone({ turnId: plan.turnId, causalIds: plan.causalIds,
    currentEffectId: plan.currentEffectId, effectIds: plan.effectIds, frozenIntents: plan.frozenIntents,
    ...(plan.frozenArtifacts?.length ? { frozenArtifacts: plan.frozenArtifacts } : {}) });
}
function originHash(origin) {
  const { hash, ...body } = origin;
  return createHash('sha256').update(JSON.stringify(body)).digest('hex');
}
function makeOrigin(plan, at) {
  const origin = { version: 1, turnId: plan.turnId, historyCommitMode: 'append', at, plan: stablePlan(plan) };
  origin.hash = originHash(origin);
  return origin;
}
function validateOriginEntry(entry, known) {
  let incoming = [];
  if (entry.state === 'heartbeat-publication-origin') incoming = [entry.heartbeatPublicationOrigin];
  else if (entry.state === 'heartbeat-publication-origin-snapshot') {
    if (!Array.isArray(entry.heartbeatPublicationOrigins)) throw new Error('publication_origin_invalid');
    incoming = entry.heartbeatPublicationOrigins;
  } else if (entry.heartbeatPublicationOrigin !== undefined || entry.heartbeatPublicationOrigins !== undefined) {
    throw new Error('publication_origin_invalid');
  }
  const accepted = [], seen = new Map();
  for (const origin of incoming) {
    if (!origin || origin.version !== 1 || origin.historyCommitMode !== 'append'
        || typeof origin.turnId !== 'string' || !origin.turnId || origin.turnId !== origin.plan?.turnId
        || !Number.isSafeInteger(origin.at) || origin.at < 0 || origin.hash !== originHash(origin)
        || Object.keys(origin).some(key => !['version', 'turnId', 'historyCommitMode', 'at', 'plan', 'hash'].includes(key))
        || JSON.stringify(stablePlan(origin.plan)) !== JSON.stringify(origin.plan)) throw new Error('publication_origin_invalid');
    const prior = seen.get(origin.turnId) || known.get(origin.turnId);
    if (prior && JSON.stringify(prior) !== JSON.stringify(origin)) throw new Error('publication_origin_conflict');
    if (!prior) { accepted.push(origin); seen.set(origin.turnId, origin); }
  }
  return accepted;
}
module.exports = { stablePlan, makeOrigin, validateOriginEntry, captureForegroundOrigin };

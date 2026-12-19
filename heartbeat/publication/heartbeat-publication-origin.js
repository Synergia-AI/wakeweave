// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { originPrefix, scanOriginSnapshot } = require('./publication-byte-window');
const { inlineLimit } = require('./publication-blocks');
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

// 读取完成后再发布整行。已知来源不可覆盖，冲突时整行作废并阻止压缩。
function restoreOrigins(window, heartbeat) {
  const pending = new Map();
  let invalid = false;
  let scannedCount = 0;
  const matched = scanOriginSnapshot(window, origin => {
    scannedCount += 1;
    if (invalid) return;
    const known = pending.has(origin.turnId) ? pending : heartbeat.heartbeatPublicationOrigins;
    try {
      const entry = { state: 'heartbeat-publication-origin', heartbeatPublicationOrigin: origin };
      if (validateOriginEntry(entry, known).length) pending.set(origin.turnId, origin);
    } catch { invalid = true; }
  });
  if (!matched) return false;
  if (invalid) heartbeat.heartbeatPublicationOriginUnavailable = true;
  else {
    for (const [id, origin] of pending) heartbeat.heartbeatPublicationOrigins.set(id, origin);
    if (window.length > inlineLimit && scannedCount > 1) heartbeat.needsMigration = true;
  }
  return true;
}

// 仍用两代读者都支持的来源数组。单份冻结计划不可拆，其他记录按字节成组。
function writeOrigins(origins, appendLine) {
  const overhead = Buffer.byteLength(originPrefix) + 2;
  let size = overhead;
  const parts = [];
  function flush() {
    appendLine(originPrefix + parts.join(',') + ']}');
    parts.length = 0;
    size = overhead;
  }
  for (const origin of origins) {
    const json = JSON.stringify(origin);
    const bytes = Buffer.byteLength(json);
    if (parts.length && size + 1 + bytes > inlineLimit) flush();
    size += bytes + Number(parts.length > 0);
    parts.push(json);
  }
  if (parts.length) flush();
}

module.exports = { stablePlan, makeOrigin, validateOriginEntry, captureForegroundOrigin, restoreOrigins, writeOrigins };

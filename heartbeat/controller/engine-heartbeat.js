// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { deployRoot, deployPath } = require('../../core/config/deploy-root.js');

function createHeartbeatLink({ backend, config, env, ownerIds, memoryRuntimeRole, heartbeatClock,
  heartbeatHooks, engineClosed, inMaintenance, log, draftRecoveryBackoffMs = 30_000 }) {
  let heartbeat = null;
  let heartbeatFailure = null;
  let unpublishedDraftRecoveryStatus = { status: 'not_started' };
  let unpublishedDraftRecovery = Promise.resolve(unpublishedDraftRecoveryStatus);
  let draftRecoveryRunning = false, draftRecoveryPending = false;
  let draftRecoveryFailures = 0, draftRecoveryNextAt = 0;
  let draftRecoveryTimer = null;
  function clearDraftRecoveryTimer() {
    if (draftRecoveryTimer) { clearTimeout(draftRecoveryTimer); draftRecoveryTimer = null; }
  }
  function requestDraftRecovery() {
    if (!heartbeat || engineClosed() || inMaintenance() || unpublishedDraftRecoveryStatus.status === 'reconciled') return;
    if (draftRecoveryRunning) { draftRecoveryPending = true; return; }
    const now = heartbeatClock();
    if (draftRecoveryNextAt > now) {
      if (!draftRecoveryTimer && draftRecoveryBackoffMs > 0) {
        draftRecoveryTimer = setTimeout(() => {
          draftRecoveryTimer = null;
          requestDraftRecovery();
        }, Math.max(1, draftRecoveryNextAt - now));
        draftRecoveryTimer.unref?.();
      }
      return;
    }
    clearDraftRecoveryTimer();
    draftRecoveryRunning = true; draftRecoveryPending = false;
    unpublishedDraftRecoveryStatus = { status: 'scanning' };
    unpublishedDraftRecovery = require('../../heartbeat/publication/heartbeat-unpublished-recovery').recoverUnpublishedDrafts(
      backend.history?.transcriptFile, heartbeat.publication, heartbeatClock, () => !engineClosed()).then(result => {
      unpublishedDraftRecoveryStatus = structuredClone(result);
      draftRecoveryRunning = false;
      if (result.status === 'reconciled') {
        draftRecoveryFailures = 0;
        draftRecoveryNextAt = 0;
      } else if (result.status === 'unavailable') {
        draftRecoveryFailures += 1;
        const base = Math.max(0, Number(draftRecoveryBackoffMs) || 0);
        const delay = base ? Math.min(300_000, base * (2 ** Math.min(draftRecoveryFailures - 1, 4))) : 0;
        draftRecoveryNextAt = delay ? heartbeatClock() + delay : 0;
        try { log('[heartbeat] 未发布草稿核对暂时不可用，原历史保留。'); } catch (_) {}
        if (draftRecoveryPending) {
          if (delay === 0) requestDraftRecovery();
          else if (!draftRecoveryTimer) {
            draftRecoveryTimer = setTimeout(() => {
              draftRecoveryTimer = null;
              requestDraftRecovery();
            }, delay);
            draftRecoveryTimer.unref?.();
          }
        }
      }
      return result;
    });
  }
  function foregroundStarted(context, receivedAt) {
    if (typeof heartbeatHooks?.foregroundStarted === 'function') {
      try { heartbeatHooks.foregroundStarted({ context, receivedAt, startedAt: heartbeatClock() }); }
      catch (_) { log('[heartbeat] 前台等待指标写入失败，普通对话继续处理'); }
    }
  }

  function start(engineApi) {
    if (config.heartbeatEnabled === true && memoryRuntimeRole === 'chat') {
      try {
        heartbeat = require('../../heartbeat/controller/heartbeat-runtime').createHeartbeatRuntime({ engine: engineApi, config, baseDir: deployRoot(), log, clock: heartbeatClock,
          activitySource: require('../../heartbeat/controller/heartbeat-activity-source').createHeartbeatActivitySource({ directory: deployPath('.heartbeat-bridge'),
            inboxFile: deployPath('telegram-live.jsonl'), ownerIds: [...ownerIds] }),
          credentialSources: () => [config, env, { providers: backend.providers, providerRegistry: [...(backend.providerRegistry?.values?.() || [])],
            foldEndpoint: backend.foldEndpoint, apiKey: backend.apiKey }] });
        heartbeat.start();
        backend.communicationRuntime = heartbeat;
        requestDraftRecovery();
        heartbeatHooks = { ...(heartbeatHooks || {}), foregroundStarted: event => heartbeat.foregroundStarted(event) };
      } catch (error) {
        try { heartbeat?.stop(); } catch (_) { /* Startup failure must not prevent the ordinary engine from starting. */ }
        heartbeat = null;
        backend.communicationRuntime = null;
        const reason = diagnosticError(error);
        heartbeatFailure = { code: 'heartbeat_startup_unavailable', at: heartbeatClock(), reason };
        log(`[heartbeat] 启动失败，心跳不可用；普通主会话继续处理。原因：${reason}`);
      }
    }
  }

  return {
    start,
    foregroundStarted,
    foregroundReceivedAt: (context, receivedAt) => heartbeat?.foregroundReceivedAt(context, receivedAt) ?? null,
    requestDraftRecovery,
    beginMaintenance: () => heartbeat?.controller.beginMaintenance(),
    endMaintenance: () => heartbeat?.controller.endMaintenance?.(),
    stop: () => { clearDraftRecoveryTimer(); return heartbeat?.stop(); },
    getHeartbeatRuntime: () => heartbeat,
    getUnpublishedDraftRecovery: () => unpublishedDraftRecovery,
    getUnpublishedDraftRecoveryStatus: () => structuredClone(unpublishedDraftRecoveryStatus),
    getHeartbeatFailure: () => heartbeatFailure && { ...heartbeatFailure },
    getFrozenForegroundPublication: causalIds => {
      const coverage = backend.history?.causalCoverage(causalIds);
      if (coverage?.overlap) throw new Error('publication_recovery_causal_overlap');
      return coverage?.turn?.publication ? structuredClone(coverage.turn.publication) : null;
    },
    inspectForegroundPublicationLineage: plan => require('../../heartbeat/publication/heartbeat-publication-lineage')
      .inspectForegroundLineage(backend.history?.transcriptFile, plan),
  };
}

// 两个入口各自传原来的所有者名单；首次请求时才加载 RPC 实现。
function heartbeatRpc(engine, ownerIds, op, payload, context) {
  return require('./heartbeat-rpc').heartbeatRpc(engine, ownerIds, op, payload, context);
}

module.exports = { createEngineHeartbeat: createHeartbeatLink, heartbeatRpc };

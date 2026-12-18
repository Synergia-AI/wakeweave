// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');

const { normalizeRequestContext } = require('../../core/turn/request-context');
const path = require('node:path');

function heartbeatRpc(engine, ownerIds, op, payload = {}, requestContext = {}) {
  const context = normalizeRequestContext(requestContext, { allowLegacy: false });
  const owners = new Set(ownerIds.map(String));
  const owner = owners.has(context.senderId) && context.senderIsBot === false;
  const bridge = context.source === 'telegram' && owner;
  const ownerDm = bridge && context.trustZone === 'dm' && context.chatId === context.senderId;
  const terminal = context.source === 'terminal' && context.trustZone === 'terminal';
  if (op === 'heartbeat_observe_owner') {
    if (!bridge || !context.causalIds.includes(String(payload.updateId))
        || String(payload.chatId) !== context.chatId || String(payload.senderId) !== context.senderId
        || payload.senderIsBot !== false) throw new Error('heartbeat_activity_identity_rejected');
  } else if (op === 'heartbeat_observe_message') {
    // 接受任意发送者的活动。发送者身份来自桥认证的原始更新，不能用载荷自报字段替代。
    if (context.source !== 'telegram' || !context.causalIds.includes(String(payload.updateId))
        || String(payload.chatId) !== context.chatId || String(payload.senderId) !== context.senderId
        || Boolean(payload.senderIsBot) !== context.senderIsBot) throw new Error('heartbeat_message_identity_rejected');
  } else if (['heartbeat_group_stop', 'heartbeat_pending', 'heartbeat_claim', 'heartbeat_finish', 'heartbeat_reconcile_foreground', 'heartbeat_foreground_lineage', 'heartbeat_delivery_review'].includes(op)) {
    if (!ownerDm) throw new Error('heartbeat_bridge_delivery_acl_rejected');
  } else if (!ownerDm && !terminal) throw new Error('heartbeat_management_acl_rejected');
  if (op === 'heartbeat_maintenance') {
    if (typeof engine.beginMaintenance !== 'function') throw new Error('maintenance_not_supported');
    return engine.beginMaintenance();
  }
  // 新桥起来先调一次；引擎没在维护态或自己正在停时什么都不做。
  if (op === 'heartbeat_maintenance_end') {
    if (typeof engine.endMaintenance !== 'function') return { maintenance: false, resumed: false, supported: false };
    return engine.endMaintenance('bridge_reconnected');
  }
  if (op === 'heartbeat_foreground_lineage') {
    return engine.inspectForegroundPublicationLineage?.(payload.plan)
      ?? { status: 'unavailable', code: 'publication_lineage_unavailable' };
  }
  const runtime = engine.getHeartbeatRuntime?.();
  if (!runtime) {
    if (engine.getHeartbeatFailure?.()) throw new Error('heartbeat_unavailable');
    return { enabled: false };
  }
  switch (op) {
    case 'heartbeat_observe_owner': return { enabled: true, ...runtime.observeOwner(payload) };
    case 'heartbeat_observe_message': return { enabled: true, ...runtime.observeMessage(payload) };
    case 'heartbeat_snapshot': return { enabled: true, ...runtime.snapshot() };
    case 'heartbeat_status': {
      const result = runtime.diagnostics.status();
      return { ...result, data: { ...result.data, memoryWorker: engine.getMemoryWorkerStatus?.() ?? { status: 'not_available' }, unpublishedDraftRecovery:
        engine.getUnpublishedDraftRecoveryStatus?.() ?? { status: 'not_available' } } };
    }
    case 'heartbeat_targets': return runtime.diagnostics.targets();
    case 'heartbeat_runs': return runtime.diagnostics.runs(payload);
    case 'heartbeat_run': return runtime.diagnostics.run(payload.runId);
    case 'heartbeat_state_history': return runtime.diagnostics.stateHistory(payload);
    case 'heartbeat_tool_receipt': return runtime.toolReceipt(payload);
    case 'heartbeat_artifacts': {
      const { manifest, bytes } = runtime.artifact(payload.artifactRef, { forTelegram: false });
      return runtime.diagnostics.envelope({ artifactRef: manifest.artifactRef, fileName: path.basename(manifest.path),
        bytes: manifest.bytes, sha256: manifest.sha256, contentBase64: bytes.toString('base64') });
    }
    case 'heartbeat_control': return runtime.diagnostics.envelope(runtime.control(payload));
    case 'heartbeat_adjust_drive': return { enabled: true, ...runtime.adjustDrive(payload) };
    case 'heartbeat_resync_activity_source': return { enabled: true, ...runtime.resyncActivitySource(payload) };
    case 'heartbeat_revise': return { enabled: true, schedule: runtime.controller.revise(payload) };
    case 'heartbeat_release': return { enabled: true, released: runtime.publication.release(payload.effectId, { ownerAuthorized: true }) };
    case 'heartbeat_delivery_review': {
      function reviewChat(effect) {
        try { return runtime.policy.resolveTarget(effect.chatRef, effect.source, { allowClosed: true }).chatId; }
        catch { return null; } // 移除的别名保留待核对，不牵连其他原稿。
      }
      function withPrimary(effect, effects) {
        const sameChatPrimaryId = require('../publication/heartbeat-publication').sameChatPrimary(effect, effects);
        return sameChatPrimaryId ? { ...effect, sameChatPrimaryId } : effect;
      }
      function reviewEffect(effect, effects) {
        effect = withPrimary(effect, effects);
        if (effect?.source === 'foreground' && !effect.current
            && ['prepared', 'dependency_abandoned'].includes(effect.status)) {
          const waitingFor = effect.dependsOn.filter(id => effects.get(id)?.status !== 'acked');
          if (!waitingFor.length) return null;
          return { ...effect, waitingFor, status: effect.status === 'prepared' ? 'dependency_wait' : effect.status };
        }
        // 已由桥核实补发的群件仍能从最近七天的补发清单回看证据。
        if (effect?.status === 'acked' && effect.receipt?.receiptId?.startsWith('operator:auto:')) return effect;
        return ['failed', 'delivery_unknown'].includes(effect?.status) || effect?.status?.startsWith('held_') ? effect : null;
      }
      // 只取相关回执，避免整份复制发信账。
      if (!payload.effectId) return { enabled: true, effects: runtime.publication.state(s => [...s.effects.values()]
        .map(effect => reviewEffect(effect, s.effects)).filter(Boolean).map(effect => ({
        ...(effect.sameChatPrimaryId ? { sameChatPrimaryId: effect.sameChatPrimaryId } : {}),
        ...(effect.waitingFor ? { waitingFor: effect.waitingFor } : {}),
        ...(effect.attemptId !== undefined ? { attemptId: effect.attemptId } : {}),
        effectId: effect.effectId, status: effect.status, chatRef: effect.chatRef,
        chatId: reviewChat(effect), source: effect.source,
        recipientDisplayName: effect.chatRef === 'owner_dm' ? requirePersonaSection('ui').OWNER_PRIVATE_RECIPIENT
          : runtime.policy.roster?.targetCatalog?.find(target => target.chatRef === effect.chatRef)?.displayName ?? effect.chatRef,
        opening: [...(effect.messages?.[0]?.text ?? effect.text ?? '').replace(/\s+/g, ' ').trim()].slice(0, 160).join(''),
        contentHash: effect.contentHash, committedAt: effect.committedAt ?? null,
        attemptedAt: effect.attemptedAt ?? null, resultAt: effect.resultAt ?? null }))) };
      if (payload.settlement) {
        const effect = runtime.publication.state(s => {
          const item = s.effects.get(payload.effectId);
          if (!item) return null;
          const { effectId, source, chatRef, contentHash, attemptId, status } = item;
          const { sameChatPrimaryId } = withPrimary(item, s.effects);
          return { effectId, source, chatRef, contentHash, attemptId, status, sameChatPrimaryId, ownerAuthorized: item.ownerAuthorized };
        });
        if (!effect) throw new Error('delivery_review_effect_unavailable');
        return { enabled: true, effect,
          ...(effect.source === 'heartbeat' && runtime.publication.heldGroupAttempt(effect) ? { heldGroupAttempt: true } : {}),
          chatId: runtime.policy.resolveTarget(effect.chatRef, effect.source, { allowClosed: true }).chatId };
      }
      const effect = runtime.publication.state(s => reviewEffect(s.effects.get(payload.effectId), s.effects));
      if (!effect) throw new Error('delivery_review_effect_unavailable');
      // 仅领取已落账、尚未回报结果的前台尝试允许桥核对分段计划缺口。
      let unreportedAttempt = false;
      if (effect.source === 'foreground' && effect.status === 'delivery_unknown' && effect.attemptId) {
        const attempt = runtime.store.get(effect.attemptId);
        unreportedAttempt = attempt?.type === 'publication_attempt' && attempt.payload.effectId === effect.effectId
          && attempt.payload.attemptId === effect.attemptId && !attempt.payload.recoveredFromBridgeReceipt
          && !runtime.store.get(effect.attemptId + ':result');
      }
      // 第二次领取后、桥冻结前断电。只有紧邻的上次明确失败，才能替换那份旧计划。
      let failedAttemptId;
      if (unreportedAttempt) {
        const number = Number(effect.attemptId.split(':').at(-1));
        const prefix = effect.effectId + ':attempt:';
        const previous = prefix + (number - 1);
        const result = runtime.store.get(previous + ':result');
        if (number > 1 && effect.attemptId === prefix + number && result?.type === 'publication_result'
            && result.payload.effectId === effect.effectId && result.payload.status === 'failed') {
          failedAttemptId = previous;
        }
      }
      return { enabled: true, effect: structuredClone(effect), ...(unreportedAttempt ? { unreportedAttempt, failedAttemptId } : {}),
        chatId: runtime.policy.resolveTarget(effect.chatRef, effect.source).chatId,
        offFile: runtime.controller.offFile,
        artifacts: (effect.artifactRefs || []).map(ref => {
          const { manifest } = runtime.artifact(ref);
          return { artifactRef: ref, fileName: path.basename(manifest.path), bytes: manifest.bytes,
            sha256: manifest.sha256, snapshotFileName: manifest.snapshot.fileName };
        }) };
    }
    // 桥每隔几秒查询一次，只取相关回执，避免反复复制整份发信账。
    case 'heartbeat_group_stop': return { enabled: true, stopped: runtime.publication.stopGroupPrimary(payload.effectId) };
    case 'heartbeat_pending': return { enabled: true, effects: runtime.publication.pending() };
    case 'heartbeat_claim': {
      const result = runtime.publication.beginDelivery(payload.effectId, payload.review);
      if (result.status === 'ready') {
        result.chatId = runtime.policy.resolveTarget(result.effect.chatRef, result.effect.source).chatId;
        result.offFile = runtime.controller.offFile;
        result.artifacts = (result.effect.artifactRefs || []).map(ref => {
          const { manifest } = runtime.artifact(ref);
          return { artifactRef: ref, fileName: path.basename(manifest.path), bytes: manifest.bytes, sha256: manifest.sha256,
            snapshotFileName: manifest.snapshot.fileName };
        });
      }
      return { enabled: true, ...result };
    }
    case 'heartbeat_finish': return { enabled: true, ...runtime.recordDelivery(payload.effectId, payload.attemptId, payload.outcome) };
    case 'heartbeat_reconcile_foreground': {
      const frozen = engine.getFrozenForegroundPublication?.(payload.causalIds);
      const current = frozen?.intents.find(intent => intent.current && intent.effectId === payload.effectId);
      if (!current || current.contentHash !== payload.contentHash) throw new Error('publication_recovery_history_mismatch');
      runtime.publication.commit(frozen.turnId, frozen.intents);
      const recovered = runtime.publication.recoverForegroundAttempt(payload.effectId, payload.contentHash, payload.outcome);
      const result = recovered.acked ? { status: 'acked', receipt: recovered.receipt }
        : runtime.recordDelivery(payload.effectId, recovered.attemptId, payload.outcome);
      runtime.recoverForegroundProjection(frozen, payload.causalIds);
      return { enabled: true, ...result };
    }
    default: throw new Error('heartbeat_unknown_operation');
  }
}

module.exports = { heartbeatRpc };

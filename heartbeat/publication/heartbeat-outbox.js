// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

function createHeartbeatOutbox({ request, receipts, sendEffect, isStopped = () => false, resolveDeferredClaim = null,
  onProjectionError = () => {}, activityRevision = () => null, clock = Date.now }) {
  if (typeof request !== 'function' || typeof sendEffect !== 'function' || !receipts) throw new Error('heartbeat_outbox_assets_required');
  const running = receipts.running;
  let pumping = null;
  async function report(outcome) {
    const deferred = receipts.store.get(`${outcome.effectId}:deferred`);
    const result = deferred
      ? await request('heartbeat_reconcile_foreground', { effectId: outcome.effectId, outcome,
        contentHash: deferred.payload.contentHash, causalIds: deferred.payload.plan.causalIds })
      : await request('heartbeat_finish', { effectId: outcome.effectId, attemptId: outcome.attemptId, outcome });
    if (result.enabled === false || result.status !== outcome.status) throw new Error('heartbeat_outbox_receipt_not_accepted');
    receipts.store.append('bridge_publication_engine_recorded', { effectId: outcome.effectId, receiptId: outcome.receiptId },
      { id: `${outcome.receiptId}:engine-recorded`, at: clock() });
    return result;
  }
  // 人工授权先于请求落盘。即使原领取仍是可重试的 429，也只能查终态或补交回执。
  async function recoverReview(effectId, actions) {
    const proof = actions.findLast(({ payload: p }) => p.action === 'abandon'
      || (p.action === 'result' && p.outcome === 'acked'));
    if (proof) {
      try {
        const result = await receipts.reportReview(request, effectId, proof.id);
        if (result?.status === 'acked' || result?.status === 'abandoned') return result;
      } catch (_) {
        try { onProjectionError('heartbeat_review_receipt_failed'); } catch (_) {}
      }
    }
    return failureDetails({ status: 'delivery_unknown' }, effectId);
  }
  // 冻结后没有请求记录也要交给人工核对，只有存在且全是明确拒绝的记录才可重试。
  function needsReview(effectId, attemptId) {
    const parts = receipts.attemptParts(effectId, attemptId);
    return !parts.length || parts.some(part => part.status !== 'failed');
  }
  async function reportDeferredUnknown(effectId) {
    const attemptId = effectId + ':deferred-attempt';
    const receiptId = attemptId + ':unresolved';
    if (!receipts.store.get(effectId + ':deferred') || receipts.store.get(receiptId + ':engine-recorded')) return;
    const frozen = receipts.plan(effectId);
    if (frozen?.attemptId !== attemptId || !needsReview(effectId, attemptId)) return;
    try { await report({ effectId, attemptId, receiptId, status: 'delivery_unknown' }); }
    catch (_) { onProjectionError('heartbeat_foreground_projection_unavailable'); }
  }
  function deliverDeferred(plan) {
    const effect = require('./heartbeat-deferred').deferredCurrent(plan);
    if (receipts.store.canDeliver && !receipts.store.canDeliver(effect.effectId, effect.contentHash)) throw new Error('publication_legacy_effect_unverified');
    if (running.has(effect.effectId)) return running.get(effect.effectId);
    const task = (async () => {
      const prior = receipts.plan(effect.effectId);
      if (prior && prior.contentHash !== effect.contentHash) throw new Error('publication_deferred_content_conflict');
      let outcome = receipts.recoverCompletedFor(effect.effectId);
      if (!outcome) {
        // RPC 断开时也不能绕道重发已冻结或人工处置的正文。保留明确被拒的原重试路径。
        const actions = receipts.operatorRecords('effectId', effect.effectId);
        if (actions.length) return recoverReview(effect.effectId, actions);
        if (prior && needsReview(effect.effectId, prior.attemptId)) {
          await reportDeferredUnknown(effect.effectId);
          return failureDetails({ status: 'delivery_unknown' }, effect.effectId, prior?.attemptId);
        }
      }
      receipts.store.append('bridge_publication_deferred', { effectId: effect.effectId, contentHash: effect.contentHash, plan },
        { id: `${effect.effectId}:deferred`, at: clock() });
      if (!outcome) {
        if (typeof resolveDeferredClaim !== 'function') throw new Error('publication_deferred_resolver_unavailable');
        const claim = await resolveDeferredClaim(plan, effect);
        // 新的延迟请求不能复用上一轮已被引擎判为失败的领取编号。
        const attemptId = `${effect.effectId}:deferred-attempt`;
        try { outcome = await sendEffect({ ...claim, effect, attemptId }, receipts); }
        catch (_) { outcome = { status: 'delivery_unknown' }; }
        outcome = { ...outcome, effectId: effect.effectId, attemptId };
      }
      if (outcome.status !== 'acked') {
        await reportDeferredUnknown(effect.effectId);
        return failureDetails(outcome, effect.effectId, outcome.attemptId);
      }
      try { return await report(outcome); }
      catch (_) {
        try { onProjectionError('heartbeat_foreground_projection_unavailable'); } catch (_) {}
        // The durable full bridge ACK is authoritative for current delivery.
        // Engine projection failure cannot turn it into an unknown/retry.
        return { ...outcome, engineProjection: 'deferred' };
      }
    })().finally(() => running.delete(effect.effectId));
    running.set(effect.effectId, task);
    return task;
  }
  function deliver(effectId) {
    if (receipts.store.canDeliver && !receipts.store.canDeliver(effectId)) throw new Error('publication_legacy_effect_unverified');
    if (running.has(effectId)) return running.get(effectId);
    const task = (async () => {
      const completed = receipts.recoverCompletedFor(effectId);
      if (completed) return report(completed);
      const actions = receipts.operatorRecords('effectId', effectId);
      // 旧版普通扣留稿在首次领取前的无效确认从未触发发送，不能挡住之后的授权释放。
      if (actions.length) {
        const orphaned = actions.every(({ payload: p }) => p.action === 'abandon' && !p.attemptId && !p.heldBeforeClaim);
        if (!orphaned) return recoverReview(effectId, actions);
        const { effect } = await request('heartbeat_delivery_review', { effectId, settlement: true });
        if (effect?.source !== 'heartbeat' || effect.status !== 'prepared') return recoverReview(effectId, actions);
      }
      // 原收件可能先于巡检恢复。先核对延迟尝试，禁止把它覆盖成下一次领取。
      const plan = receipts.plan(effectId);
      if (plan?.attemptId === effectId + ':deferred-attempt'
          && needsReview(effectId, plan.attemptId)) {
        await reportDeferredUnknown(effectId);
        return failureDetails({ status: 'delivery_unknown' }, effectId, plan.attemptId);
      }
      const guardJournalSeq = receipts.store.lastSeq ?? receipts.store.entries().at(-1)?.seq ?? 0;
      const guardNativeActivityRevision = activityRevision();
      const claim = await request('heartbeat_claim', { effectId });
      if (!claim.enabled || claim.status !== 'ready') return claim;
      if (receipts.store.canDeliver && !receipts.store.canDeliver(effectId, claim.effect?.contentHash)) {
        throw new Error('publication_legacy_effect_unverified');
      }
      let outcome;
      try {
        if (claim.sameChatPrimaryId && receipts.targetConflict({ effectId: claim.sameChatPrimaryId }, claim.chatId)) {
          outcome = { status: 'failed', noRemoteEffect: true, errorCode: 'publication_target_conflict' };
        } else outcome = await sendEffect({ ...claim, guardJournalSeq, guardNativeActivityRevision }, receipts);
      }
      catch (_) { outcome = { status: 'delivery_unknown' }; }
      const payload = { ...outcome, effectId, attemptId: claim.attemptId };
      if (payload.status === 'acked') return report(payload);
      return failureDetails(await request('heartbeat_finish', { effectId, attemptId: claim.attemptId, outcome: payload }), effectId, claim.attemptId);
    })().finally(() => running.delete(effectId));
    running.set(effectId, task);
    return task;
  }
  function failureDetails(outcome, effectId, attemptId) {
    const plan = receipts.plan(effectId);
    const id = attemptId || plan?.attemptId;
    const keys = plan && plan.attemptId === id ? plan.partKeys : [];
    const parts = (keys || []).slice(0, 64).map(key => {
      const partId = `${effectId}:part:${key}`;
      const part = receipts.part(partId);
      return part?.attemptId === id ? part : { partId, status: 'not_attempted' };
    });
    const metadata = require('../../core/durable/delivery-failure-metadata').deliveryFailureMetadata({
      deliveryParts: parts, deliveryPartCount: (keys || []).length,
    });
    return { ...outcome, effectId, attemptId: id || null,
      deliveryParts: metadata.parts, deliveryPartCount: metadata.partCount };
  }
  async function deliverPlan(plan) {
    let primary = null;
    if (plan.currentEffectId) {
      try { primary = await (plan.publicationDeferred ? deliverDeferred(plan) : deliver(plan.currentEffectId)); }
      catch (error) {
        if (!Array.isArray(plan.frozenIntents) || !Array.isArray(plan.causalIds)) throw error;
        primary = await deliverDeferred({ ...plan, publicationDeferred: true });
      }
    }
    if (plan.currentEffectId && primary?.status !== 'acked') return { current: failureDetails(primary, plan.currentEffectId, primary?.attemptId), targets: [] };
    if (primary?.engineProjection === 'deferred') return { current: primary,
      targets: (plan.effectIds || []).filter(id => id !== plan.currentEffectId)
        .map(effectId => ({ effectId, status: 'publication_deferred' })) };
    const targets = [];
    for (const effectId of plan.effectIds || []) if (effectId !== plan.currentEffectId) {
      try { targets.push(await deliver(effectId)); }
      catch (_) {
        try { onProjectionError('heartbeat_target_projection_unavailable'); } catch (_) {}
        targets.push({ effectId, status: 'publication_deferred' });
      }
    }
    return { current: primary, targets };
  }
  function pump() {
    if (pumping) return pumping;
    pumping = (async () => {
      // 先补报已落盘的未决尝试、整封回执和人工处置，补报过程不调用 Telegram。
      const { store } = receipts;
      const recovery = store.receiptRecovery;
      const isRecorded = receiptId => {
        const id = `${receiptId}:engine-recorded`;
        return typeof store.has === 'function' ? store.has(id) : Boolean(store.get(id));
      };
      receipts.recoverPlans();
      const deferred = recovery ? recovery.deferredAttempts() : receipts.state(({ plans, receipts }) =>
        [...plans].filter(([id, plan]) => !receipts.has(id) && plan.attemptId === id + ':deferred-attempt')
          .map(([id]) => id));
      for (const id of deferred) if (!running.has(id)) await reportDeferredUnknown(id);
      for (const item of recovery ? recovery.forPump(isRecorded) : receipts.recoverCompleted()) {
        try {
          // 上一条补报等待引擎期间，并行投递可能已补报了这一条。
          if (!isRecorded(item.receiptId)) {
            await report(recovery ? recovery.read(item.seq).payload : item);
          }
        } catch (_) {
          // Keep the full ACK for a later projection retry; other effects may proceed.
          try { onProjectionError('heartbeat_outbox_receipt_failed'); } catch (_) {}
        }
      }
      for (const [effectId, operatorId] of receipts.pendingReviews()) {
        try { await receipts.reportReview(request, effectId, operatorId); }
        catch (_) { try { onProjectionError('heartbeat_review_receipt_failed'); } catch (_) {} }
      }
      const pending = await request('heartbeat_pending', {});
      if (!pending.enabled) return;
      // Foreground current replies retain their existing ingress/batcher lifecycle.
      // 原来一条抛错整趟 pump 就断，排在后面的信每 30 秒都卡在它后面。一条一条各自兜住。
      for (const effect of pending.effects) {
        if (effect.source === 'foreground' && effect.current && isStopped(effect.turnId)) {
          // 只撤下从未领取的主稿。已有分段或人工回执时保留原证据，先让回报恢复。
          if (!running.has(effect.effectId) && !receipts.plan(effect.effectId)
              && !receipts.operatorRecords('effectId', effect.effectId).length) {
            try { await request('heartbeat_group_stop', { effectId: effect.effectId }); }
            catch (_) { onProjectionError('heartbeat_group_stop_failed'); }
          }
          continue;
        }
        if (effect.source === 'foreground' && effect.current && !effect.ownerAuthorized) continue;
        try { await deliver(effect.effectId); }
        catch (_) { try { onProjectionError('heartbeat_outbox_effect_failed'); } catch (__) { /* 只记账 */ } }
      }
    })().finally(() => { pumping = null; });
    return pumping;
  }
  // 独立唤醒发送队列，避免写好的心跳信等待下一次三十秒长轮询。
  // 桥每 3 秒用这个看一眼：引擎那边有能发的才真推（真推照旧先补交回执），没有就只是一次很小的查询。
  async function pumpIfPending() {
    if (pumping) return pumping;
    const pending = await request('heartbeat_pending', {});
    if (!pending.enabled || !pending.effects.some(effect => !(effect.source === 'foreground' && effect.current && !effect.ownerAuthorized && !isStopped(effect.turnId)))) return null;
    return pump();
  }
  return { deliver, deliverPlan, pump, pumpIfPending, receipts };
}

module.exports = { createHeartbeatOutbox };

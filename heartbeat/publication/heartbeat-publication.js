// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const crypto = require('node:crypto');
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

function normalizeIntent({ turnId, source, chatRef, text, current = false, dependsOn = [], drive = null,
  intentId = null, reason = null, messages = null, artifactRefs = [], originalText = null, originalMessages = null }) {
  if (typeof turnId !== 'string' || !turnId || !['foreground', 'heartbeat'].includes(source)
      || typeof chatRef !== 'string' || !chatRef || typeof text !== 'string' || !text.trim()
      || typeof current !== 'boolean' || !Array.isArray(dependsOn)
      || dependsOn.some(id => typeof id !== 'string' || !id)) throw new Error('Invalid publication intent');
  // Both tool names and publicText must call this normalizer with the same primary flag.
  if (intentId !== null && (typeof intentId !== 'string' || !intentId.trim()
      || typeof reason !== 'string' || !reason.trim() || current)) throw new Error('publication_independent_intent_requires_reason');
  const effectId = current ? `${turnId}:current:primary` : `${turnId}:chat:${chatRef}${intentId === null ? '' : `:${intentId}`}`;
  if (dependsOn.includes(effectId)) throw new Error('publication_self_dependency');
  if (!Array.isArray(artifactRefs) || artifactRefs.some(ref => typeof ref !== 'string' || !ref)
      || new Set(artifactRefs).size !== artifactRefs.length) throw new Error('publication_artifact_refs_invalid');
  if (messages !== null && (!current || !Array.isArray(messages) || !messages.length
      || messages.some(m => typeof m.text !== 'string' || !m.text.trim()
        || m.replyToMessageId !== null && (!Number.isSafeInteger(m.replyToMessageId) || m.replyToMessageId <= 0)
        || typeof m.replyTargetIsHuman !== 'boolean'))) throw new Error('publication_current_messages_invalid');
  // Mark only new group heartbeat intents before freezing; preserve the authored draft.
  const heartbeatOpening = source === 'heartbeat' && chatRef !== 'owner_dm';
  if (heartbeatOpening) {
    originalText = originalText ?? text;
    if (typeof originalText !== 'string') throw new Error('publication_original_text_invalid');
    text = `💓 ${originalText}`;
    if (messages) {
      originalMessages = originalMessages ?? structuredClone(messages);
      messages = originalMessages.map((message, index) => ({ ...message,
        text: index === 0 ? `💓 ${message.text}` : message.text }));
    }
  }
  const body = { chatRef, text, ...(messages ? { messages } : {}), ...(artifactRefs.length ? { artifactRefs } : {}) };
  return { effectId, turnId, publicationPlanId: turnId, sequence: dependsOn.length ? 1 : 0,
    source, chatRef, text, drive, current, intentId, reason,
    ...(heartbeatOpening ? { heartbeatOpening: true, originalText, ...(originalMessages ? { originalMessages } : {}) } : {}),
    dependsOn: [...new Set(dependsOn)], ...(messages ? { messages: structuredClone(messages) } : {}),
    ...(artifactRefs.length ? { artifactRefs: [...artifactRefs] } : {}), contentHash: digest(body) };
}

function publicationState(records, state = { effects: new Map(), committedTurns: new Map() }) {
  const { effects, committedTurns, prepared, effectOrder } = state;
  function syncPrepared(effect) {
    if (!prepared) return;
    if (effect.status === 'prepared') prepared.set(effect.effectId, effectOrder.get(effect.effectId));
    else prepared.delete(effect.effectId);
  }
  for (const record of records) {
    const p = record.payload;
    if (record.type === 'publication_commit') {
      committedTurns.set(p.turnId, record.id);
      for (const intent of p.intents) {
        const effect = { ...intent, status: p.held ? p.heldReason || 'held_user_returned' : 'prepared',
          committedAt: record.at, committedSeq: record.seq, attemptId: null, receipt: null };
        effects.set(effect.effectId, effect);
        if (effectOrder && !effectOrder.has(effect.effectId)) effectOrder.set(effect.effectId, effectOrder.size);
        syncPrepared(effect);
      }
      continue;
    }
    if (!publicationTypes.includes(record.type)) continue;
    const control = record.type === 'heartbeat_control_commit';
    if (control && !p.releaseEffectId) continue;
    const effect = effects.get(control ? p.releaseEffectId : p.effectId);
    if (!effect) continue;
    if (record.type === 'publication_attempt') {
      Object.assign(effect, { status: 'delivery_unknown', attemptId: p.attemptId, attemptedAt: record.at });
    } else if (record.type === 'publication_result' || record.type === 'publication_reconcile') {
      // 旧版曾把网关错误写为明确失败。后续限流不能证明更早的请求未送达。
      if (p.status === 'failed' && p.httpStatus >= 500 && p.httpStatus < 600) effect.gatewayUnknown = true;
      const status = effect.gatewayUnknown && p.status === 'failed' ? 'delivery_unknown' : p.status;
      Object.assign(effect, { status, receipt: p.receipt, resultAt: record.at,
        errorCode: p.errorCode ?? null, httpStatus: p.httpStatus ?? null, retryAfter: p.retryAfter ?? null });
      // 放弃主回复与撤下同轮待发项共用一条记录，不能在两次写入之间遗留自动投递。
      if (p.status === 'abandoned') for (const id of p.dependentIds || []) {
        const child = effects.get(id);
        if (child?.status === 'prepared' && child.dependsOn.includes(effect.effectId)) {
          child.status = 'dependency_abandoned';
          syncPrepared(child);
        }
      }
    } else if (record.type === 'publication_release' || control) {
      if (effect.status.startsWith('held_')) Object.assign(effect, { status: 'prepared', ownerAuthorized: true });
    } else if (record.type === 'publication_hold') {
      if (effect.status === 'prepared') effect.status = p.reason || 'held_user_returned';
    } else continue;
    syncPrepared(effect);
  }
  return { effects, committedTurns };
}
const publicationTypes = [
  'publication_commit', 'publication_attempt', 'publication_result', 'publication_reconcile',
  'publication_release', 'publication_hold', 'heartbeat_control_commit',
];
function reducePublicationRecord(state, record) {
  publicationState([record], state);
  return state;
}
const reduceAttemptCount = (state, record) => {
  const id = record.payload.effectId;
  state.set(id, (state.get(id) || 0) + 1);
  return state;
};

function sameChatPrimary(effect, effects) {
  if (effect?.source !== 'foreground' || effect.current) return;
  return effect.dependsOn?.find(id => {
    const parent = effects.get(id);
    return parent?.current && parent.turnId === effect.turnId && parent.chatRef === effect.chatRef;
  });
}

class HeartbeatPublication {
  constructor({ store, validateTarget, validateText, validateFrozenTarget = validateTarget, validateArtifact = null, beforeSend = null, clock = Date.now }) {
    if (!store || typeof validateTarget !== 'function' || typeof validateText !== 'function') {
      throw new Error('Publication requires journal and host-side target/text validation');
    }
    this.store = store;
    this.validateTarget = validateTarget;
    this.validateFrozenTarget = validateFrozenTarget;
    this.validateText = validateText;
    this.validateArtifact = validateArtifact;
    this.clock = clock;
    this.beforeSend = beforeSend;
    this.running = new Set();
  }
  state(select = value => value) {
    return this.#project(({ effects, committedTurns }) => select({ effects, committedTurns }));
  }
  #project(select) {
    const initial = { effects: new Map(), committedTurns: new Map(), prepared: new Map(), effectOrder: new Map() };
    if (typeof this.store.project === 'function') {
      return this.store.project(reducePublicationRecord, initial, { types: publicationTypes, select });
    }
    const records = this.store.entries({ types: publicationTypes });
    publicationState(records, initial);
    return select(initial);
  }
  pending() {
    return this.#project(({ effects, prepared }) => {
      // 释放旧信后，按效果最早入账的顺序恢复原位置。
      return [...prepared].sort((a, b) => a[1] - b[1]).map(([id]) => {
        const { effectId, turnId, source, current, ownerAuthorized } = effects.get(id);
        return { effectId, turnId, source, current, ownerAuthorized: ownerAuthorized === true };
      });
    });
  }
  attemptCount(effectId) {
    if (typeof this.store.project === 'function') return this.store.project(reduceAttemptCount, new Map(),
      { types: ['publication_attempt'], select: state => state.get(effectId) || 0 });
    return this.store.entries({ types: ['publication_attempt'] }).filter(record => record.payload.effectId === effectId).length;
  }
  checkArtifacts(intent) {
    for (const ref of intent.artifactRefs || []) {
      if (typeof this.validateArtifact !== 'function') throw new Error('publication_artifact_resolver_unavailable');
      this.validateArtifact(ref);
    }
  }
  prepare(args) {
    const intent = normalizeIntent(args);
    this.validateTarget(intent);
    this.validateText(intent.text);
    for (const message of intent.messages || []) this.validateText(message.text);
    this.checkArtifacts(intent);
    return intent;
  }
  plan(turnId, candidates) {
    if (typeof turnId !== 'string' || !turnId || !Array.isArray(candidates)) {
      throw new Error('Invalid publication commit');
    }
    const byId = new Map();
    for (const candidate of candidates) {
      const intent = normalizeIntent(candidate);
      this.validateFrozenTarget(intent); this.validateText(intent.text);
      for (const message of intent.messages || []) this.validateText(message.text);
      this.checkArtifacts(intent);
      if (intent.turnId !== turnId) throw new Error('publication_wrong_turn');
      const prior = byId.get(intent.effectId);
      if (prior && JSON.stringify(prior) !== JSON.stringify(intent)) throw new Error('publication_conflict');
      byId.set(intent.effectId, intent);
    }
    const intents = [...byId.values()];
    this.state(state => {
      function visit(id, path = []) {
        if (path.includes(id)) throw new Error('publication_dependency_cycle');
        const intent = byId.get(id) ?? state.effects.get(id);
        if (!intent) throw new Error('publication_missing_dependency');
        for (const dep of intent.dependsOn) visit(dep, [...path, id]);
      }
      for (const intent of intents) visit(intent.effectId);
      return null;
    });
    return intents;
  }
  commit(turnId, candidates, { held = false, heldReason = 'held_user_returned' } = {}) {
    if (typeof held !== 'boolean') throw new Error('Invalid publication commit');
    if (held && !['held_user_returned', 'held_emergency_off', 'held_paused', 'held_budget_exhausted', 'held_activity_unavailable'].includes(heldReason)) {
      throw new Error('publication_hold_reason_invalid');
    }
    const intents = this.plan(turnId, candidates);
    const payload = { turnId, intents, held, ...(held && heldReason !== 'held_user_returned' ? { heldReason } : {}) };
    this.store.append('publication_commit', payload, { id: `publication:${turnId}:commit`, at: this.clock() });
    return intents;
  }
  held() { return this.state(state => [...state.effects.values()].filter(e => e.status.startsWith('held_'))); }
  release(effectId, { ownerAuthorized = false } = {}) {
    if (!ownerAuthorized) throw new Error('publication_release_requires_owner');
    const effect = this.state(state => state.effects.get(effectId));
    if (!effect?.status.startsWith('held_')) return false;
    this.store.append('publication_release', { effectId }, { id: `${effectId}:release:${this.store.lastSeq}`, at: this.clock() });
    return true;
  }
  hold(effectId, reason = 'held_user_returned') {
    if (!['held_user_returned', 'held_group_closed', 'held_emergency_off'].includes(reason)) throw new Error('publication_hold_reason_invalid');
    const effect = this.state(state => state.effects.get(effectId));
    if (!effect || effect.status !== 'prepared') return false;
    this.store.append('publication_hold', { effectId, reason }, { id: `${effectId}:hold:${this.store.lastSeq}`, at: this.clock() });
    return true;
  }
  beginDelivery(effectId, review = null) {
    const { effect, dependenciesAcked, sameChatPrimaryId } = this.state(state => {
      const effect = state.effects.get(effectId);
      // 心跳草稿的依赖若已扣留且不会原样发送，可视为前序已处理，避免无关草稿一直排队。
      const settled = id => { const status = state.effects.get(id)?.status;
        return status === 'acked' || (review && status === 'abandoned') || (effect?.source === 'heartbeat' && typeof status === 'string' && status.startsWith('held_')); };
      const sameChatPrimaryId = sameChatPrimary(effect, state.effects);
      return { effect, dependenciesAcked: effect?.dependsOn.every(settled) ?? false, sameChatPrimaryId };
    });
    if (!effect) throw new Error('publication_unknown_effect');
    // 已冻结的扣留件沿用原尝试号。先退出可释放状态，再允许人工发第一段。
    if (review?.heldAttemptId) {
      if (effect.status !== 'held_group_closed' || review.heldAttemptId !== effect.attemptId
          || !this.heldGroupAttempt(effect) || review.contentHash !== effect.contentHash
          || (!/^\d+$/.test(review.commandId) && review.commandId !== 'auto:' + digest(effectId).slice(0, 12))) {
        throw new Error('publication_review_claim_invalid');
      }
      const guard = this.beforeSend?.(structuredClone(effect));
      if (guard && guard.status !== 'ready') return guard;
      this.validateTarget(effect);
      this.store.append('publication_reconcile', { effectId, status: 'delivery_unknown', receipt: null,
        operatorId: 'operator:' + review.commandId + ':authorize' },
      { id: effect.attemptId + ':held-review', at: this.clock() });
      return { status: 'ready', effect: structuredClone(effect), attemptId: effect.attemptId };
    }
    // 只有主人针对这封信的明确选择，才可以越过已放弃的前序。
    if (review && (effect.source !== 'foreground' || effect.status !== 'dependency_abandoned'
        || effect.contentHash !== review.contentHash || !/^\d+$/.test(review.commandId))) {
      throw new Error('publication_review_claim_invalid');
    }
    // Ordinary ingress owns its existing retry budget/backoff. A failed result
    // is durable proof of no remote effect; uncertain sends must never retry.
    const retryCurrent = effect.status === 'failed' && effect.source === 'foreground' && effect.current;
    if (effect.status !== 'prepared' && !retryCurrent && !review) return { status: effect.status, receipt: effect.receipt,
      httpStatus: effect.httpStatus ?? null, retryAfter: effect.retryAfter ?? null };
    if (!dependenciesAcked) return { status: 'dependency_wait' };
    const guard = this.beforeSend?.(structuredClone(effect));
    if (guard && guard.status !== 'ready') {
      if (guard.status.startsWith('held_')) this.hold(effectId, guard.status);
      return guard;
    }
    this.validateTarget(effect); this.validateText(effect.text);
    for (const message of effect.messages || []) this.validateText(message.text);
    this.checkArtifacts(effect);
    const attemptNumber = this.attemptCount(effectId) + 1;
    const attemptId = `${effectId}:attempt:${attemptNumber}`;
    // An RPC timeout after this append is unknown, not permission to claim again.
    this.store.append('publication_attempt', { effectId, attemptId,
      ...(review ? { reviewCommandId: review.commandId } : {}) }, { id: attemptId, at: this.clock() });
    return { status: 'ready', effect: structuredClone(effect), attemptId,
      ...(sameChatPrimaryId ? { sameChatPrimaryId } : {}) };
  }
  heldGroupAttempt(effect) {
    if (!effect.attemptId) return false;
    const prior = this.store.get(effect.attemptId + ':result');
    return prior?.type === 'publication_result' && prior.payload.effectId === effect.effectId
      && prior.payload.status === 'held_group_closed';
  }
  stopGroupPrimary(effectId) {
    const effect = this.state(state => state.effects.get(effectId));
    if (!effect?.current || effect.source !== 'foreground' || effect.status !== 'prepared'
        || effect.attemptId || effect.chatRef === 'owner_dm') return false;
    this.#recordAbandon(effect, { reason: 'group_stop' });
    return true;
  }
  #abandon(effect, review) {
    if (!['delivery_unknown', 'failed', 'dependency_abandoned'].includes(effect.status)
        && !(effect.status === 'held_group_closed' && this.heldGroupAttempt(effect))) {
      throw new Error('publication_review_abandon_invalid');
    }
    return this.#recordAbandon(effect, { operatorId: 'operator:' + review.commandId + ':authorize' });
  }
  #recordAbandon(effect, evidence) {
    const dependentIds = this.state(({ effects }) => [...effects.values()]
      .filter(e => e.turnId === effect.turnId && e.source === 'foreground' && !e.current
        && e.status === 'prepared' && e.dependsOn.includes(effect.effectId)).map(e => e.effectId));
    const payload = { effectId: effect.effectId, status: 'abandoned', receipt: null,
      ...evidence, dependentIds };
    this.store.append('publication_reconcile', payload, { id: effect.effectId + ':abandoned', at: this.clock() });
    return payload;
  }
  finishDelivery(effectId, attemptId, outcome) {
    const effect = this.state(state => state.effects.get(effectId));
    if (!effect || effect.attemptId !== attemptId) throw new Error('publication_wrong_attempt');
    const review = outcome?.review;
    if (review) {
      const verifiedResend = outcome.status === 'acked' && !review.confirmed
        && review.commandId === 'auto:' + digest(effectId).slice(0, 12);
      const beforeClaim = !attemptId && review.confirmed === true && (effect.status === 'held_group_closed'
        || (effect.status === 'prepared' && effect.ownerAuthorized && review.heldBeforeClaim === true));
      const heldReview = (beforeClaim || this.heldGroupAttempt(effect)) && outcome.status === 'acked';
      if ((effect.source !== 'foreground' && !heldReview) || effect.contentHash !== review.contentHash
          || outcome.effectId !== effectId || (!verifiedResend && !/^\d+$/.test(review.commandId))) {
        throw new Error('publication_review_identity_invalid');
      }
      if (outcome.status === 'abandoned') return this.#abandon(effect, review);
      const ids = outcome.messageIds;
      const confirmed = review.confirmed === true;
      const proof = confirmed
        ? (review.confirmationMessageId === undefined || (Number.isSafeInteger(review.confirmationMessageId)
          && review.confirmationMessageId > 0)) && Array.isArray(ids) && ids.length === 0
        : Array.isArray(ids) && ids.length > 0 && ids.every(id => Number.isSafeInteger(id) && id > 0);
      if (!proof || outcome.status !== 'acked' || outcome.allPartsAcked !== true
          || outcome.receiptId !== 'operator:' + review.commandId + ':authorize') {
        throw new Error('publication_review_receipt_invalid');
      }
      if (beforeClaim) {
        // 领取前没有投递尝试。主人确认只记复核，不伪造发送编号和远端消息号。
        const receipt = { status: 'acked', effectId, receiptId: outcome.receiptId, allPartsAcked: true,
          messageIds: [], confirmationMessageId: review.confirmationMessageId };
        const payload = { effectId, status: 'acked', receipt };
        this.store.append('publication_reconcile', payload, { id: effectId + ':confirmed', at: this.clock() });
        return payload;
      }
    }
    if (!attemptId || effect.status === 'abandoned') throw new Error('publication_wrong_attempt');
    const acked = outcome?.status === 'acked' && outcome.effectId === effectId
      && typeof outcome.receiptId === 'string' && !!outcome.receiptId
      && outcome.allPartsAcked === true;
    const held = ['held_user_returned', 'held_group_closed', 'held_emergency_off'].includes(outcome?.status)
      && outcome.noRemoteEffect === true;
    const status = acked ? 'acked' : held ? outcome.status : outcome?.status === 'failed' && outcome.noRemoteEffect === true
      && !(outcome.httpStatus >= 500 && outcome.httpStatus < 600) ? 'failed' : 'delivery_unknown';
    const safeReasons = ['bot_chain_cap', 'batch_cancelled', 'held_user_returned', 'held_group_closed', 'held_emergency_off', 'emergency_off_unavailable',
      'publication_target_conflict', 'publication_artifact_missing', 'publication_artifact_integrity_failed',
      'publication_artifact_invalid'];
    const artifact = safeReasons.includes(outcome?.errorCode) && outcome.errorCode.startsWith('publication_artifact_');
    const payload = { effectId, status, ...(artifact ? { failureStage: 'artifact', attemptId } : {}), receipt: acked ? {
      status, effectId, receiptId: outcome.receiptId, allPartsAcked: true,
      messageIds: Array.isArray(outcome.messageIds) ? outcome.messageIds.filter(Number.isSafeInteger) : [],
      ...(review?.confirmationMessageId ? { confirmationMessageId: review.confirmationMessageId } : {}),
    } : null, errorCode: status === 'acked' ? null : safeReasons.includes(outcome?.errorCode) ? outcome.errorCode : 'publication_not_acked',
    ...(status === 'failed' ? {
      httpStatus: Number.isInteger(outcome?.httpStatus) && outcome.httpStatus >= 400 && outcome.httpStatus < 600 ? outcome.httpStatus : null,
      retryAfter: Number.isFinite(outcome?.retryAfter) && outcome.retryAfter > 0 ? outcome.retryAfter : null,
    } : {}) };
    const prior = this.store.get(`${attemptId}:result`);
    if (prior && JSON.stringify(prior.payload) === JSON.stringify(payload)) return structuredClone(payload);
    // A durable bridge receipt can resolve unknown; the old event stays intact.
    if (prior) {
      const reviewable = review && (prior.payload.status === 'failed' || this.heldGroupAttempt(effect));
      if (!acked || (prior.payload.status !== 'delivery_unknown' && !reviewable)) {
        throw new Error('publication_result_conflict');
      }
      this.store.append('publication_reconcile', payload, { id: `${attemptId}:reconcile`, at: this.clock() });
    } else this.store.append('publication_result', payload, { id: `${attemptId}:result`, at: this.clock() });
    return structuredClone(payload);
  }
  recoverForegroundAttempt(effectId, contentHash, outcome) {
    const effect = this.state(state => state.effects.get(effectId));
    if (!effect || effect.source !== 'foreground' || !effect.current || effect.contentHash !== contentHash
        || effect.status === 'abandoned' || outcome?.effectId !== effectId
        || !(outcome.status === 'acked' && outcome.allPartsAcked === true
          || (outcome.status === 'delivery_unknown' && outcome.attemptId === effectId + ':deferred-attempt'
            && outcome.receiptId === outcome.attemptId + ':unresolved'))
        || typeof outcome.receiptId !== 'string' || !outcome.receiptId) throw new Error('publication_foreground_recovery_invalid');
    if (effect.status === 'acked') return { acked: true, receipt: effect.receipt };
    if (effect.status === 'delivery_unknown') return { attemptId: effect.attemptId };
    const number = this.attemptCount(effectId) + 1;
    const attemptId = `${effectId}:attempt:${number}`;
    this.store.append('publication_attempt', { effectId, attemptId, recoveredFromBridgeReceipt: true },
      { id: attemptId, at: this.clock() });
    return { attemptId };
  }
  async deliver(effectId, sender) {
    if (this.running.has(effectId)) return { status: 'busy' };
    if (typeof sender !== 'function') throw new Error('Missing publication sender');
    const claim = this.beginDelivery(effectId);
    if (claim.status !== 'ready') return claim;
    this.running.add(effectId);
    try {
      let outcome;
      try { outcome = await sender(claim.effect, { attemptId: claim.attemptId }); }
      catch (_) { outcome = { status: 'delivery_unknown', errorCode: 'sender_exception' }; }
      return this.finishDelivery(effectId, claim.attemptId, outcome);
    } finally { this.running.delete(effectId); }
  }
}

module.exports = { sameChatPrimary, normalizeIntent, publicationState, HeartbeatPublication };

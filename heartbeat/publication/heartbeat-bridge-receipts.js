// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { createHash } = require('node:crypto');
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const receiptTypes = ['bridge_publication_plan', 'bridge_publication_attempt', 'bridge_publication_result', 'bridge_publication_complete'];
function checkedPart(part) {
  if (part?.status === 'failed' && part.gatewayUnknown) {
    return { ...part, status: 'delivery_unknown' };
  }
  return part;
}

function reduceReceipt(state, record) {
  const { parts, receipts, plans } = state, p = record.payload;
  if (record.type === 'bridge_publication_plan') plans.set(p.effectId, p);
  if (record.type === 'bridge_publication_attempt') {
    const prior = parts.get(p.partId);
    parts.set(p.partId, { ...p, status: 'delivery_unknown', ...(prior?.gatewayUnknown && { gatewayUnknown: true }) });
  }
  if (record.type === 'bridge_publication_result') {
    const part = parts.get(p.partId);
    if (part && part.requestId === p.requestId) {
      Object.assign(part, p);
      if (p.status === 'failed' && p.httpStatus >= 500 && p.httpStatus < 600) part.gatewayUnknown = true;
    }
  }
  if (record.type === 'bridge_publication_complete') receipts.set(p.effectId, p);
  return state;
}

// 独立桥账也按稿件增量索引。普通投递不能为了判断是否已人工接管而逐封读取全部操作。
function indexOperatorByEffect(index, record) {
  const { effectId } = record.payload;
  if (!index.has(effectId)) index.set(effectId, []);
  index.get(effectId).push(record);
  return index;
}

// 复核和发件箱各自创建回执读取器，共用同一本收件账。在途状态只活到进程退出。
const liveDeliveries = new WeakMap();

// Separate bridge-owned journal: the daemon remains the sole engine-journal writer.
class HeartbeatBridgeReceipts {
  constructor({ store, clock = Date.now, groupWitness }) {
    this.groupWitness = groupWitness;
    this.store = store;
    this.clock = clock;
    const journal = store.inbox || store;
    if (!liveDeliveries.has(journal)) liveDeliveries.set(journal, new Map());
    this.running = liveDeliveries.get(journal);
  }
  isDelivering(effectId) { return this.running.has(effectId); }
  state(select = value => value) {
    if (this.store.receiptRecovery) return structuredClone(select(this.store.receiptRecovery.state()));
    const initial = { parts: new Map(), receipts: new Map(), plans: new Map() };
    if (typeof this.store.project === 'function') return this.store.project(reduceReceipt, initial,
      { types: receiptTypes, select });
    return select(this.store.entries().reduce(reduceReceipt, initial));
  }
  plan(effectId) {
    const recovery = this.store.receiptRecovery;
    return recovery ? recovery.plan(effectId) : this.state(state => state.plans.get(effectId));
  }
  // 清单、分段操作和整封结算必须使用同一份计划。旧清单没有尝试号，显式空值表示尚未领取。
  reviewPlan(effect, plan = this.plan(effect.effectId)) {
    const { effectId, attemptId, contentHash } = effect;
    if (!plan?.partKeys?.length || !contentHash || plan.contentHash !== contentHash) return null;
    if (attemptId === undefined || plan.attemptId === attemptId) return plan;
    if (!attemptId || plan.attemptId !== effectId + ':deferred-attempt') return null;
    const deferred = this.store.get(effectId + ':deferred')?.payload;
    return deferred?.contentHash === contentHash && deferred.plan?.currentEffectId === effectId ? plan : null;
  }
  part(partId) {
    const recovery = this.store.receiptRecovery;
    return checkedPart(recovery ? recovery.part(partId) : this.state(state => state.parts.get(partId)));
  }
  attemptParts(effectId, attemptId) {
    return (this.store.receiptRecovery?.attemptParts(effectId, attemptId) ?? this.state(state =>
      [...state.parts.values()].filter(part => part.effectId === effectId && part.attemptId === attemptId))).map(checkedPart);
  }
  operatorRecords(field, key) {
    const recovery = this.store.receiptRecovery;
    if (recovery) return recovery.operatorRecords(field, key);
    if (field === 'effectId' && typeof this.store.project === 'function') {
      return this.store.project(indexOperatorByEffect, new Map(), {
        types: ['bridge_publication_operator'], select: index => index.get(key) || [],
      });
    }
    return this.store.entries({ types: ['bridge_publication_operator'] }).filter(row => row.payload[field] === key);
  }
  async reportReview(request, effectId, operatorId) {
    return require('./heartbeat-review-recovery').reportReview(this, request, effectId, operatorId);
  }
  pendingReviews() {
    const recovery = this.store.receiptRecovery;
    if (recovery) return recovery.pendingReviews();
    const ids = new Map();
    for (const { payload: p, id } of this.store.entries({ types: ['bridge_publication_operator'] })) {
      if (p.action === 'abandon' || (p.action === 'result' && p.outcome === 'acked'
          && this.hasOperatorAction('operator:' + p.commandId + ':authorize'))) ids.set(p.effectId, id);
    }
    return [...ids].filter(([, id]) => !this.store.get(id + ':engine-recorded'));
  }
  hasOperatorAction(id) {
    const recovery = this.store.receiptRecovery;
    return recovery ? recovery.hasOperatorAction(id) : this.store.get(id)?.type === 'bridge_publication_operator';
  }
  targetConflict(effect, chatId, plan = this.plan(effect.effectId)) {
    // 同一轮同聊天的独立信即便还没有自身计划，也受主稿实际投递目标约束。
    if (effect.sameChatPrimaryId && this.targetConflict({ effectId: effect.sameChatPrimaryId }, chatId)) return true;
    const targets = this.savedTargets(effect.effectId, plan);
    if (!targets.size && this.legacyRequest(effect.effectId, plan)) return true;
    if (chatId != null) targets.add(String(chatId));
    return targets.size > 1;
  }
  legacyRequest(effectId, plan) {
    return plan?.partKeys?.some(key => this.part(effectId + ':part:' + key));
  }
  savedTargets(effectId, plan) {
    const targets = new Set();
    if (plan?.chatId != null) targets.add(String(plan.chatId));
    for (const key of plan?.partKeys ?? []) {
      const part = this.part(effectId + ':part:' + key);
      const message = part?.result?.result ?? part?.result;
      if (part?.status === 'acked') targets.add(String(message?.chat?.id));
      if (part?.chatId != null) targets.add(String(part.chatId));
    }
    for (const { payload } of this.operatorRecords('effectId', effectId)) {
      if (payload.chatId != null) targets.add(String(payload.chatId));
    }
    return targets;
  }
  prepare(effectId, attemptId, partKeys, contentHash, chatId) {
    if (![effectId, attemptId, contentHash].every(v => typeof v === 'string' && v)
        || !Array.isArray(partKeys) || !partKeys.length
        || partKeys.some(key => typeof key !== 'string' || !key) || new Set(partKeys).size !== partKeys.length) {
      throw new Error('publication_bridge_plan_invalid');
    }
    const prior = this.plan(effectId);
    const targets = this.savedTargets(effectId, prior);
    // 旧计划只留请求摘要。核对完整参数前不把当前别名解析出的群号写成历史事实。
    const legacy = !targets.size && this.legacyRequest(effectId, prior);
    if (legacy && (prior.contentHash !== contentHash || JSON.stringify(prior.partKeys) !== JSON.stringify(partKeys)
        || !this.part(effectId + ':part:' + partKeys[0]))) throw new Error('publication_target_conflict');
    if (chatId != null) targets.add(String(chatId));
    if (targets.size > 1) throw new Error('publication_target_conflict');
    this.store.append('bridge_publication_plan', { effectId, attemptId, partKeys, contentHash,
      ...(!legacy && chatId != null ? { chatId: String(chatId) } : {}) },
      { id: `${attemptId}:bridge-plan`, at: this.clock() });
  }
  tracker(effectId, attemptId, partKey) {
    if (![effectId, attemptId, partKey].every(v => typeof v === 'string' && v)) throw new Error('publication_tracker_identity_required');
    const partId = `${effectId}:part:${partKey}`;
    return {
      before: (method, params) => {
        const plan = this.plan(effectId);
        if (!plan || plan.attemptId !== attemptId || !plan.partKeys.includes(partKey)) throw new Error('publication_part_not_in_frozen_plan');
        if (plan.chatId != null && plan.chatId !== String(params.chat_id)) throw new Error('publication_target_conflict');
        const payloadHash = hash({ method, params });
        const prior = this.part(partId);
        if (prior && prior.attemptId !== attemptId && prior.status !== 'failed') throw new Error('publication_tracker_wrong_attempt');
        if (prior?.status === 'failed' && prior.chatId == null && prior.payloadHash !== payloadHash) {
          throw new Error('publication_target_conflict');
        }
        if (prior?.status === 'acked') {
          if (prior.payloadHash !== payloadHash) throw new Error('publication_part_content_conflict');
          return { cached: true, result: structuredClone(prior.result) };
        }
        if (prior?.status === 'delivery_unknown') {
          const error = new Error('publication_part_delivery_unknown');
          error.deliveryOutcome = 'unknown';
          throw error;
        }
        const requestNumber = (prior?.requestNumber ?? 0) + 1;
        const requestId = `${partId}:request:${requestNumber}`;
        this.store.append('bridge_publication_attempt', { effectId, attemptId, partId, requestId,
          requestNumber, payloadHash, method, chatId: String(params.chat_id) }, { id: requestId, at: this.clock() });
        this.groupWitness?.beginRequest(params.chat_id, requestId);
        return { requestId, partId, chatId: String(params.chat_id) };
      },
      ack: (token, result) => {
        const message = result?.result ?? result;
        if (!Number.isSafeInteger(message?.message_id) || message.message_id <= 0
            || message?.chat?.id == null || String(message.chat.id) !== token.chatId) {
          throw new Error('publication_part_ack_missing_identity');
        }
        const saved = { message_id: message.message_id, chat: { id: message.chat.id } };
        this.store.append('bridge_publication_result', { partId, requestId: token.requestId, status: 'acked',
          result: result?.result ? { ok: true, result: saved } : saved },
        { id: `${token.requestId}:result`, at: this.clock() });
      },
      failure: (token, error) => {
        // 发前已登记未知。传输层标为未知的网关响应不能当作明确拒绝。
        // 建连阶段就失败（拒绝连接、建连超时，Telegram 一个字节都没收到）同样确定没发出去，
        // 此类失败与旧发送路径使用同一判断，避免误记为送达不明后永久扣住。
        const wire = Number(error?.status);
        const status = error?.notSent === true && wire >= 200 && wire < 300 ? error.telegramErrorCode : wire;
        const http = error?.deliveryOutcome !== 'unknown' && Number.isInteger(status) && status >= 400 && status < 500;
        const known = error?.cancelledBeforeRequest === true || http || require('../../core/durable/connect-phase-failure').isConnectPhaseFailure(error);
        this.store.append('bridge_publication_result', { partId, requestId: token.requestId,
          status: known ? 'failed' : 'delivery_unknown', httpStatus: http ? status : null,
          retryAfter: http && Number.isFinite(error?.retryAfter) && error.retryAfter > 0 ? error.retryAfter : null,
          transportCodes: require('../../core/durable/telegram-error-diagnostics').telegramErrorDiagnostics(error).transportCodes },
        { id: `${token.requestId}:result`, at: this.clock() });
      },
    };
  }
  complete(effectId, attemptId, partKeys) {
    if (!Array.isArray(partKeys) || !partKeys.length || new Set(partKeys).size !== partKeys.length) {
      throw new Error('publication_receipt_requires_all_parts');
    }
    const recovery = this.store.receiptRecovery;
    const state = recovery ? null : this.state();
    const plan = recovery ? recovery.plan(effectId) : state.plans.get(effectId);
    if (!plan || plan.attemptId !== attemptId || JSON.stringify(plan.partKeys) !== JSON.stringify(partKeys)) {
      throw new Error('publication_receipt_partial_plan');
    }
    const selected = partKeys.map(key => {
      const id = `${effectId}:part:${key}`;
      return recovery ? recovery.part(id) : state.parts.get(id);
    });
    if (selected.some(part => !part || part.status !== 'acked' || part.attemptId !== attemptId)) {
      throw new Error('publication_receipt_partial');
    }
    const outcome = { status: 'acked', effectId, attemptId, receiptId: `${attemptId}:bridge-receipt`,
      allPartsAcked: true, messageIds: selected.map(part => (part.result.result ?? part.result).message_id), partKeys };
    this.store.append('bridge_publication_complete', outcome, { id: outcome.receiptId, at: this.clock() });
    return structuredClone(outcome);
  }
  completed() {
    return this.store.receiptRecovery?.completed() ?? this.state(state => [...state.receipts.values()]);
  }
  recoverPlans() {
    // 只把各段都已 acked 的计划交给 complete()：缺段的计划 complete() 也只会抛 partial，
    // 却要先整份克隆一次账本状态；死掉的缺段计划越攒越多，每次补发巡检都要卡几秒。
    const ready = this.store.receiptRecovery?.readyPlans() ?? this.state(({ plans, parts, receipts }) => [...plans.values()].filter(plan =>
      !receipts.has(plan.effectId) && plan.partKeys.every(key => {
        const part = parts.get(`${plan.effectId}:part:${key}`);
        return part && part.status === 'acked' && part.attemptId === plan.attemptId;
      })));
    for (const plan of ready) {
      try { this.complete(plan.effectId, plan.attemptId, plan.partKeys); }
      catch (error) { if (!/^publication_receipt_partial/.test(error.message)) throw error; }
    }
  }
  recoverCompleted() {
    this.recoverPlans();
    return this.completed();
  }
  recoverCompletedFor(effectId) {
    this.recoverPlans();
    const recovery = this.store.receiptRecovery;
    return recovery ? recovery.completedFor(effectId) : this.state(state => state.receipts.get(effectId));
  }
}

module.exports = { HeartbeatBridgeReceipts };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 发件箱启动只找能补齐的计划和需要转交的完整回执。保留每个键的原顺序，值指向原件。
// 一次尝试后可以有多条匹配的 result；按原 reduceReceipt 的顺序合并，不能只取末条。
class InboxReceiptRecovery {
  constructor(read) {
    this.read = read;
    this.plans = new Map();
    this.uncompletedPlans = new Map();
    this.parts = new Map();
    this.partsByAttempt = new Map();
    this.receipts = new Map();
    this.operatorByEffect = new Map();
    this.operatorByCommand = new Map();
    this.operatorIds = new Set();
    this.reviewReports = new Map();
    this.groupPrimaries = new Map();
    this.inFlight = new Map();
  }
  add(record) {
    const { type, payload, seq } = record;
    switch (type) {
      case 'bridge_publication_operator': {
        const key = JSON.stringify([payload.effectId, payload.commandId, payload.partKey]);
        if (payload.action === 'attempt') this.inFlight.set(key, seq);
        if (payload.action === 'result') this.inFlight.delete(key);
        this.operatorIds.add(record.id);
        if (payload.action === 'result' && payload.outcome === 'acked') {
          this.indexPrimary(payload.effectId, payload.chatId);
        }
        // 缺少授权的历史散段不能合成整封回执，保留索引供查阅，空跑不逐条查引擎。
        if (payload.action === 'abandon' || (payload.action === 'result' && payload.outcome === 'acked'
            && this.operatorIds.has('operator:' + payload.commandId + ':authorize'))) {
          this.reviewReports.set(payload.effectId, record.id);
        }
        for (const [index, key] of [[this.operatorByEffect, payload.effectId], [this.operatorByCommand, payload.commandId]]) {
          if (!index.has(key)) index.set(key, []);
          index.get(key).push(seq);
        }
        break;
      }
      case 'bridge_publication_engine_recorded':
        if (payload.operatorId) this.reviewChecked(payload.effectId, payload.operatorId);
        break;
      case 'bridge_publication_plan':
        this.plans.set(payload.effectId, seq);
        if (!this.receipts.has(payload.effectId)) {
          this.uncompletedPlans.set(payload.effectId, { keys: payload.partKeys, attemptId: payload.attemptId });
        }
        break;
      case 'bridge_publication_complete':
        this.receipts.set(payload.effectId, { seq, receiptId: payload.receiptId });
        this.uncompletedPlans.delete(payload.effectId);
        break;
      case 'bridge_publication_attempt': {
        this.inFlight.set(payload.requestId, seq);
        const previous = this.parts.get(payload.partId);
        const part = { seq, requestId: payload.requestId, result: 0, status: 'delivery_unknown',
          order: previous?.order ?? seq, effectId: payload.effectId, attemptId: payload.attemptId };
        if (previous?.gatewayUnknown) part.gatewayUnknown = true;
        this.indexAttempt(payload.partId, previous, part);
        this.parts.set(payload.partId, part);
        break;
      }
      case 'bridge_publication_result': {
        this.inFlight.delete(payload.requestId);
        const part = this.parts.get(payload.partId);
        if (part && part.requestId === payload.requestId) {
          if (!part.result) part.result = seq;
          else if (Array.isArray(part.result)) part.result.push(seq);
          else part.result = [part.result, seq];
          if (Object.hasOwn(payload, 'effectId')) part.effectId = payload.effectId;
          if (Object.hasOwn(payload, 'attemptId') && payload.attemptId !== part.attemptId) {
            this.indexAttempt(payload.partId, part, payload);
            part.attemptId = payload.attemptId;
          }
          if (payload.status === 'failed' && payload.httpStatus >= 500 && payload.httpStatus < 600) {
            part.gatewayUnknown = true;
          }
          if (Object.hasOwn(payload, 'status')) part.status = payload.status;
          if (payload.status === 'acked') {
            const message = payload.result?.result ?? payload.result;
            this.indexPrimary(part.effectId, message?.chat?.id);
          }
        }
        break;
      }
    }
  }
  // 限冷启动取得独占锁并读完原账后调用。结束旧进程的请求生命周期，送达结论仍然未知。
  interruptPrevious(store) {
    for (const seq of [...this.inFlight.values()]) {
      const { type, payload, id } = this.read(seq);
      if (!store.canDeliver(payload.effectId)) continue;
      if (type === 'bridge_publication_operator') {
        store.append(type, { ...payload, action: 'result', outcome: 'delivery_unknown', interrupted: true },
          { id: id + ':interrupted' });
      } else {
        const { partId, requestId } = payload;
        store.append('bridge_publication_result', { partId, requestId, status: 'delivery_unknown', interrupted: true },
          { id: requestId + ':interrupted' });
      }
    }
  }
  // 旧群批可被收件账淘汰，发布回执仍保留主稿实际送达的群。停止时只取该群轮次。
  indexPrimary(effectId, chatId) {
    const chat = String(chatId);
    if (!chat.startsWith('-') || !effectId?.endsWith(':current:primary')) return;
    if (!this.groupPrimaries.has(chat)) this.groupPrimaries.set(chat, new Set());
    this.groupPrimaries.get(chat).add(effectId.slice(0, -':current:primary'.length));
  }
  groupTurns(chatId) { return this.groupPrimaries.get(chatId)?.values() ?? []; }
  indexAttempt(id, prior, next) {
    if (prior && prior.attemptId === next.attemptId) return;
    if (prior) {
      const ids = this.partsByAttempt.get(prior.attemptId);
      ids.delete(id);
      if (!ids.size) this.partsByAttempt.delete(prior.attemptId);
    }
    if (!this.partsByAttempt.has(next.attemptId)) this.partsByAttempt.set(next.attemptId, new Set());
    this.partsByAttempt.get(next.attemptId).add(id);
  }
  attemptParts(effectId, attemptId) {
    return [...(this.partsByAttempt.get(attemptId) ?? [])].filter(id => this.parts.get(id).effectId === effectId)
      .sort((a, b) => this.parts.get(a).order - this.parts.get(b).order).map(id => this.part(id));
  }
  pendingReviews() { return [...this.reviewReports]; }
  reviewChecked(effectId, operatorId) {
    // 不完整的结果等下一笔操作再核对。旧回报在途时追加的新结果不能被移走。
    if (this.reviewReports.get(effectId) === operatorId) this.reviewReports.delete(effectId);
  }
  hasOperatorAction(id) { return this.operatorIds.has(id); }
  operatorRecords(field, key) {
    const index = field === 'effectId' ? this.operatorByEffect : this.operatorByCommand;
    return (index.get(key) ?? []).map(seq => this.read(seq));
  }
  plan(effectId) {
    const seq = this.plans.get(effectId);
    return seq && this.read(seq).payload;
  }
  part(id) {
    const part = this.parts.get(id);
    if (!part) return;
    const value = { ...this.read(part.seq).payload, status: 'delivery_unknown' };
    if (Array.isArray(part.result)) {
      for (const seq of part.result) Object.assign(value, this.read(seq).payload);
    } else if (part.result) Object.assign(value, this.read(part.result).payload);
    if (part.gatewayUnknown) value.gatewayUnknown = true;
    return value;
  }
  state() {
    const plans = new Map(), parts = new Map(), receipts = new Map();
    for (const [id, seq] of this.plans) plans.set(id, this.read(seq).payload);
    for (const id of this.parts.keys()) parts.set(id, this.part(id));
    for (const [id, { seq }] of this.receipts) receipts.set(id, this.read(seq).payload);
    return { parts, receipts, plans };
  }
  deferredAttempts() {
    const ids = [];
    for (const [id, plan] of this.uncompletedPlans) {
      if (plan.attemptId === id + ':deferred-attempt') ids.push(id);
    }
    return ids;
  }
  readyPlans() {
    const ready = [];
    // 缺段和送达不明只看索引；可补齐时再读取原计划和各段凭据。
    for (const [id, { keys, attemptId }] of this.uncompletedPlans) {
      const confirmed = keys.every(key => {
        const part = this.parts.get(`${id}:part:${key}`);
        return part?.status === 'acked' && part.attemptId === attemptId;
      });
      if (confirmed) ready.push(this.plan(id));
    }
    return ready;
  }
  completedFor(effectId) {
    const receipt = this.receipts.get(effectId);
    return receipt && this.read(receipt.seq).payload;
  }
  completed() {
    return [...this.receipts.values()].map(({ seq }) => this.read(seq).payload);
  }
  // 先固定本轮遍历的成员；引擎确认可以 await，期间追加及压缩不改变这一轮选中的回执。
  forPump(isRecorded) {
    const pending = [];
    for (const item of this.receipts.values()) {
      if (!isRecorded(item.receiptId)) pending.push(item);
    }
    return pending;
  }
}
module.exports = { InboxReceiptRecovery };

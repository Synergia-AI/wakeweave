// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 复核回执独立于原始分段账。只在整封有证据时回报，旧的 unknown 留在原处。
function reviewOutcome(receipts, effect, chatId) {
  const { effectId, contentHash, attemptId } = effect;
  const records = receipts.operatorRecords('effectId', effectId)
    .filter(({ payload: p }) => p.contentHash === contentHash && (!p.attemptId || p.attemptId === attemptId));
  const disposition = records.findLast(({ payload: p }) => p.action === 'abandon');
  if (disposition) {
    const { commandId, reason, confirmationMessageId } = disposition.payload;
    const review = { contentHash, commandId };
    if (!reason) return { status: 'abandoned', effectId, review };
    if (reason !== 'owner_confirmed_received' || (!attemptId && !disposition.payload.heldBeforeClaim)) return null;
    // 旧按钮只保留了确认更新号。卡片编号与实际投递的消息编号不可混用。
    return { status: 'acked', effectId, allPartsAcked: true, receiptId: disposition.id,
      messageIds: [], review: { ...review, confirmed: true, confirmationMessageId,
        ...(disposition.payload.heldBeforeClaim ? { heldBeforeClaim: true } : {}) } };
  }
  const plan = receipts.reviewPlan(effect);
  if (!attemptId || !plan || receipts.targetConflict(effect, chatId, plan)) return null;
  const results = new Map();
  let commandId;
  for (const { payload: p } of records) {
    if (p.action === 'result' && p.outcome === 'acked' && plan.partKeys.includes(p.partKey)
        && String(p.chatId) === String(chatId) && Number.isSafeInteger(p.messageId) && p.messageId > 0) {
      results.set(p.partKey, p.messageId);
      commandId = p.commandId;
    }
  }
  if (!commandId) return null;
  const messageIds = plan.partKeys.map(key => {
    const part = receipts.part(effectId + ':part:' + key);
    if (part?.attemptId === plan.attemptId && part.status === 'acked') {
      const message = part.result?.result ?? part.result;
      if (String(message?.chat?.id) === String(chatId)) return message.message_id;
    }
    return results.get(key);
  });
  if (messageIds.some(id => !Number.isSafeInteger(id) || id <= 0)) return null;
  // 以持久化授权号把整封回执和各段结果关联起来。
  const receiptId = 'operator:' + commandId + ':authorize';
  if (!records.some(r => r.id === receiptId && r.payload.action === 'resend'
      && String(r.payload.chatId) === String(chatId))) return null;
  return { status: 'acked', effectId, messageIds, receiptId,
    allPartsAcked: true, review: { contentHash, commandId } };
}

// 回报前断电也能从原操作重建。回报丢响应时先查引擎终态，永远不重做 Telegram 请求。
async function reportReview(receipts, request, effectId, operatorId) {
  const { store } = receipts;
  const recorded = store.get(operatorId + ':engine-recorded');
  const claim = await request('heartbeat_delivery_review', { effectId, settlement: true });
  if (!claim.enabled) return;
  const { effect, chatId } = claim;
  const checked = () => store.receiptRecovery?.reviewChecked(effectId, operatorId);
  if (recorded) return { status: effect.status, effectId };
  if (effect.source !== 'foreground' && !claim.heldGroupAttempt
      && !(!effect.attemptId && (effect.status === 'held_group_closed'
        || (effect.status === 'prepared' && effect.ownerAuthorized)))) return checked();
  let status = effect.status;
  if (!['acked', 'abandoned'].includes(effect.status)) {
    // 目标恢复后应能继续回报原处置，不能把冲突当作已检查完的残缺记录移出队列。
    const outcome = reviewOutcome(receipts, effect, chatId);
    if (outcome?.status !== 'abandoned' && receipts.targetConflict(effect, chatId)) return;
    if (!outcome) return checked();
    const result = await request('heartbeat_finish', { effectId, attemptId: effect.attemptId, outcome });
    if (!result.enabled || result.status !== outcome.status) throw new Error('publication_review_not_accepted');
    status = result.status;
  }
  store.append('bridge_publication_engine_recorded', { effectId, receiptId: operatorId, operatorId },
    { id: operatorId + ':engine-recorded', at: receipts.clock() });
  return { status, effectId };
}

module.exports = { reportReview };

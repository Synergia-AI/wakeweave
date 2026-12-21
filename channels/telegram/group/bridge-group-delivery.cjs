// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
const { groupReplyDeliveryKey } = require('../../../core/durable/durable-outbound.js');
const { redactTelegramId } = require('../../../core/contracts/telegram-log-redact.cjs');

// 静默批只在最后一条消息附一份已读回执，避免逐条打表情。有正文回复时由回复承担回执。
// 正常路径和崩溃重放共用此处理。Telegram 只接受允许表里的免费表情，避免发送后被拒绝。
// 不在表里的退回 👀；带变体选择符的 ❤️ 归一成 ❤。
const TELEGRAM_REACTION_EMOJI = new Set(['👍', '👎', '❤', '🔥', '🥰', '👏', '😁', '🤔', '🤯', '😱', '🤬', '😢', '🎉', '🤩',
  '🤮', '💩', '🙏', '👌', '🕊', '🤡', '🥱', '🥴', '😍', '🐳', '❤‍🔥', '🌚', '🌭', '💯', '🤣', '⚡', '🍌', '🏆', '💔', '🤨',
  '😐', '🍓', '🍾', '💋', '🖕', '😈', '😴', '😭', '🤓', '👻', '👨‍💻', '👀', '🎃', '🙈', '😇', '😨', '🤝', '✍', '🤗', '🫡',
  '🎅', '🎄', '☃', '💅', '🤪', '🗿', '🆒', '💘', '🙉', '🦄', '😘', '💊', '🙊', '😎', '👾', '🤷‍♂', '🤷', '🤷‍♀', '😡']);
function normalizeReactionEmoji(emoji) {
  const bare = String(emoji || '').trim().replace(/️/g, '');
  return TELEGRAM_REACTION_EMOJI.has(bare) ? bare : '👀';
}
function createGroupDelivery({ tg, inbox, confirmGroupContextCursor, acknowledgeSettledEngineResult,
  failedGroupChats, batchPublicationPlans, publicationGroupGuards, notifyHeartbeatExperience,
  batchExperienceNotes, groupTitleFor, heartbeatForegroundOutbox, groupCarry, PRIVATE_USERS,
  sendMessage, GROUP_REPLY_DELIVERY_UNKNOWN_RETRY_AFTER_MS, offerHeldGroupReply = () => {} }) {
  const deliveredPlans = new WeakSet();
  async function sendGroupReaction(chatId, messageId, emoji) {
    const chosen = normalizeReactionEmoji(emoji);
    await tg('setMessageReaction', {
      chat_id: chatId,
      message_id: messageId,
      reaction: [{ type: 'emoji', emoji: chosen }],
    });
    console.log(`群聊沉默 react chat=${redactTelegramId(chatId)} msg=${messageId} emoji=${chosen}${chosen !== emoji ? `（原 ${emoji}）` : ''}`);
  }

  function completeGroupBatch(chatId, batch) {
    const tDone0 = Date.now();
    const record = inbox.markGroupBatch(batch);
    confirmGroupContextCursor(String(chatId), batch);
    // batcher 在 settleBatch 后会同步开始下一批；外层 completion.then(markDone)
    // 此时还没运行。必须在成功回调返回前落账，否则下一批把刚 ACK 的前批误判
    // 成未恢复，平白 paused 30 秒并触发 bot 故障熔断。仅完整发送后到达此回调。
    for (const id of record?.updateIds || []) {
      if (!inbox.isDone(id)) inbox.markDone(id);
    }
    // markDone 将 engineRecovery 转为持久的 engineAcks；外层 completion
    // 此时已读不到 engineRecovery。全批落账后再释放缓存，且同一请求只发一次。
    const settled = new Map();
    for (const id of record?.updateIds || []) {
      for (const recovery of inbox.getStateHeader(id)?.engineAcks || []) {
        settled.set(recovery.requestId, recovery);
      }
    }
    for (const recovery of settled.values()) acknowledgeSettledEngineResult(recovery);
    if (failedGroupChats.get(String(chatId)) === record?.batchId) failedGroupChats.delete(String(chatId));
    void notifyHeartbeatExperience(batchExperienceNotes.get(batch), groupTitleFor(chatId, batch));
    batchExperienceNotes.delete(batch);
    batchPublicationPlans.delete(batch);
    const doneMs = Date.now() - tDone0;
    if (doneMs >= 1000) console.log(`[group-complete] chat=${redactTelegramId(chatId)} ms=${doneMs}`);
  }

  function holdGroupUnknownBatch(chatId, batch, error) {
    if (error?.holdDeliveryUnknown !== true
      || !(error.deliveryOutcome === 'unknown' || error.deliveryUnknown)) return false;
    const record = inbox.markGroupBatch(batch);
    for (const id of record?.updateIds || []) {
      if (!inbox.isDone(id)) inbox.markDeliveryHeld(id, error);
    }
    // Inference consumed this input; delivery remains unknown, never ACK/done.
    confirmGroupContextCursor(String(chatId), batch);
    if (failedGroupChats.get(String(chatId)) === record?.batchId) failedGroupChats.delete(String(chatId));
    batchPublicationPlans.delete(batch);
    // 扣住以后告诉人类：原稿和按钮只进人类私聊，群里不发任何东西，补不补由人类定。
    // 旧发信路径没有发布编号，送达复核里查不到原稿，不推。
    if (typeof error.publicationEffectId === 'string' && error.publicationEffectId) {
      try { offerHeldGroupReply(error.publicationEffectId, String(chatId)); }
      catch (offerError) { console.log(`[group-held-offer] 没排上推送：${diagnosticError(offerError)}`); }
    }
    return true;
  }

  async function sendGroupReply(chatId, reply, batch, shouldSend, replyIndex) {
    const plan = batchPublicationPlans.get(batch);
    if (plan?.currentEffectId) {
      if (Number(replyIndex) > 0 && deliveredPlans.has(batch)) return true;
      publicationGroupGuards.set(plan.currentEffectId, shouldSend);
      let result, outbox;
      try {
        outbox = await heartbeatForegroundOutbox(plan);
        result = await outbox.deliverPlan(plan);
      } finally {
        // deliverPlan 已等待本轮依赖。不能删去并发接任者的检查。
        if (publicationGroupGuards.get(plan.currentEffectId) === shouldSend) {
          publicationGroupGuards.delete(plan.currentEffectId);
        }
        if (outbox) {
          try { require('./group-spoken').rememberPublication({ plan, chatId, receipts: outbox.receipts, carry: groupCarry }); }
          catch (error) { console.log(`[group-carry] ACK 统计暂未投影：${diagnosticError(error)}`); }
        }
      }
      if (result.current?.status === 'abandoned') { deliveredPlans.add(batch); return true; }
      if (result.current?.status !== 'acked') {
        const error = require('../../../core/durable/delivery-failure-metadata').publicationFailureError('群当前入口稿件尚未全部送达', result.current, plan.currentEffectId);
        error.holdDeliveryUnknown = result.current?.status === 'delivery_unknown';
        throw error;
      }
      deliveredPlans.add(batch);
      return true;
    }
      // key 由回复正文而不是“本次 batch 恰好包含哪些 update”决定。崩溃恢复时原 batch
      // 可能只剩一个未完成 update；causal transcript 会重放同一正文，此 key 仍完全相同，
      // 已确认送达的那条就不会因为 batch 子集变化而重复发进群。
      // 按角色显式提交的 replyToMessageId 选择回复锚点。整批回应可以提交 null，避免被强行绑到某一句。
      // 逐条记录实际耗时，过去只记失败重试，会漏掉成功但缓慢的发送。
    const tSend0 = Date.now();
    // 即便群里关闭回复锚，本批能证实目标是非机器人用户时也要保留，以便用户收到对自己的回复通知。
    const replyTarget = reply.replyToMessageId == null ? null : String(reply.replyToMessageId);
    const replyTargetIsHuman = Boolean(replyTarget && batch.some((message) =>
      String(message.messageId) === replyTarget
      && !message.senderIsBot
      && PRIVATE_USERS.has(String(message.senderId))));
    const sent = await sendMessage(
        chatId,
        reply.text,
        reply.replyToMessageId || null,
        {
            shouldSend,
            replyTargetIsHuman,
            deliveryUnknownRetryAfterMs: GROUP_REPLY_DELIVERY_UNKNOWN_RETRY_AFTER_MS,
            relatedUpdateIds: batch.map((message) => message.updateId).filter((id) => Number.isFinite(Number(id))),
            deliveryKey: groupReplyDeliveryKey(reply.text, replyIndex),
        },
      ).catch(error => {
        if (error?.deliveryOutcome === 'unknown' || error?.deliveryUnknown) error.holdDeliveryUnknown = true;
        // 受限群拿不到 coord 限速租约时这条还没发出去。这是等协调服务回来，
        // 不是这批消息自己的失败：沿用 pauseRetry（paused、不涨 attempts、到期再试），不再约一分钟烧进死信。
        else if (error?.code === 'COORD_UNAVAILABLE') { error.pauseRetry = true; error.retryAfterMs = 30_000; }
        throw error;
      });
    console.log(`[group-send] chat=${redactTelegramId(chatId)} idx=${replyIndex} ms=${Date.now() - tSend0} ok=${sent !== false}`);
    if (sent) {
      try { require('./group-spoken').rememberLegacy({ inbox, carry: groupCarry, chatId, text: reply.text,
        updateIds: batch.map(message => message.updateId), deliveryKey: groupReplyDeliveryKey(reply.text, replyIndex) }); }
      catch (error) { console.log(`[group-carry] ACK 统计暂未投影：${diagnosticError(error)}`); }
    }
    return sent;
  }
  return { sendGroupReaction, completeGroupBatch, holdGroupUnknownBatch, sendGroupReply };
}
module.exports = { createGroupDelivery, normalizeReactionEmoji };

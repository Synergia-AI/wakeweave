// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
const { redactSensitiveText } = require('../../../safety/safety.cjs');
const { redactTelegramId } = require('../../../core/contracts/telegram-log-redact.cjs');
const { createTrackedTelegramMutationSender, isFrozenReply } = require('./telegram-delivery-policy.js');
const { sendWithMissingReplyFallback, buildReplyParameters } = require('./telegram-reply-fallback.js');

function splitTelegramText(text) {
  const parts = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + 4000, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])
        && /[\uDC00-\uDFFF]/.test(text[end])) end -= 1;
    parts.push(text.slice(start, end));
    start = end;
  }
  return parts;
}

// 如果角色在回复时记录了心跳感受，等普通回复送达后再把该笔记录折叠发给用户。
// 只读展示：发不出去只记日志，不影响回复、不重试；按 turnId 去重。群里改的也只发主人私聊，不进群。
function createOutboundMessages({ identity: { relatedUpdateIds, makeDeliveryKey, recordOutboundAck },
  inbox, NO_REPLY_GROUPS, RATE_LIMITED_GROUPS, RATE_LIMIT_STATE_DIR, stickerMarker, resolveSticker, tg,
  sendWithGroupRateLimit }) {
  async function sendMessage(chatId, text, replyToMessageId = null, options = {}) {
    if (!options.requireMessageReceipt) return sendParts(chatId, text, replyToMessageId, options);
    // 通知按整封记账。任一段已经送出，后续段的限流、建连失败或本地记账错误都不能重送首段。
    let sent = false, message;
    try {
      const delivered = await sendParts(chatId, text, replyToMessageId, options, result => {
        sent = true;
        message = result?.result;
      });
      if (sent && !delivered) throw new Error('通知仅部分送达');
      return options.returnMessageReceipt && delivered ? message : delivered;
    } catch (error) {
      if (!sent) throw error;
      throw Object.assign(new Error('通知已有分段送达', { cause: error }), {
        deliveryUnknown: true, partialDelivery: true, status: error?.status, retryAfter: error?.retryAfter,
      });
    }
  }

  async function sendParts(chatId, text, replyToMessageId, options, onReceipt) {
    // Configured rooms can disable reply anchors to prevent bot-to-bot reply loops.
    // 关闭回复锚用于避免机器人套娃，直接剥离所有锚会同时吞掉用户期待的回复通知。
    // 调用方确认对象是用户时保留锚。身份不明时仍移除。
    if (NO_REPLY_GROUPS.has(String(chatId)) && options.replyTargetIsHuman !== true) replyToMessageId = null;
    // 出站文本统一过审，防止可读取的内部信息被发送到聊天。
    const safeText = redactSensitiveText(String(text ?? ''));
    const { retryTransport } = options;
    const requireMessageReceipt = options.requireMessageReceipt || isFrozenReply(options.deliveryKey);
    const sendTransport = retryTransport === false || requireMessageReceipt
      ? async (method, params) => {
        options.signal?.throwIfAborted();
        const result = await tg(method, params, null, false, { retryTransport, requireMessageReceipt });
        onReceipt?.(result);
        return result;
      } : tg;
    // 掷骰子：整条回复恰好是一个骰子emoji → 发真的 TG dice 动画
    const DICE_EMOJI = ['🎲', '🎯', '🏀', '⚽', '🎳', '🎰'];
    const updateIds = relatedUpdateIds(options);
    const stickerChoice = stickerMarker?.parseStickerMarker(safeText) ?? null;
    const sticker = stickerChoice ? await resolveSticker(stickerChoice).catch((error) => {
      console.log(`[sticker] 没换成贴纸，按原文发：${diagnosticError(error)}`);
      return null;
    }) : null;
    if (sticker) {
      // 投递 key、发布回执都和普通文字第 0 片同形（part-0）：心跳发布、group-spoken、重放都按这个对账，不另开一种
      const deliveryKey = makeDeliveryKey('sendMessage', chatId, replyToMessageId, safeText, 'part-0', options.deliveryKey);
      if (updateIds.length && updateIds.every((id) => inbox.isDelivered(id, deliveryKey))) return true;
      const params = { chat_id: chatId, sticker: sticker.fileId };
      if (replyToMessageId) params.reply_parameters = buildReplyParameters(replyToMessageId);
      const sendOnce = createTrackedTelegramMutationSender({
        sendOnce: sendTransport,
        inbox,
        updateIds,
        deliveryKey,
        chatId,
        retryAfterMs: options.deliveryUnknownRetryAfterMs ?? inbox.retryMaxMs,
        publicationTracker: options.publicationTracker?.(`message-${options.publicationMessageIndex || 0}:part-0`),
      });
      const result = await sendWithGroupRateLimit(
        chatId,
        () => sendWithMissingReplyFallback(sendOnce, 'sendSticker', params, { log: console.log, shouldSend: options.shouldSend }),
        {
          log: console.log,
          shouldSend: options.shouldSend,
          rateLimitedGroupIds: [...RATE_LIMITED_GROUPS],
          ...(RATE_LIMIT_STATE_DIR ? { stateDir: RATE_LIMIT_STATE_DIR } : {}),
        },
      );
      if (result?.skipped) return false;
      recordOutboundAck(chatId, 'sendSticker', result, updateIds, deliveryKey);
      console.log(`[sticker] ${redactTelegramId(chatId)} 发了 ${sticker.set}:${sticker.entry.key}`);
      return true;
    }
    if (DICE_EMOJI.includes(safeText.trim())) {
      const deliveryKey = makeDeliveryKey('sendDice', chatId, replyToMessageId, safeText.trim(), '', options.deliveryKey);
      if (updateIds.length && updateIds.every((id) => inbox.isDelivered(id, deliveryKey))) return true;
      const params = { chat_id: chatId, emoji: safeText.trim() };
      if (replyToMessageId) params.reply_parameters = buildReplyParameters(replyToMessageId);
      const sendOnce = createTrackedTelegramMutationSender({
        sendOnce: sendTransport,
        inbox,
        updateIds,
        deliveryKey,
        chatId,
        retryAfterMs: options.deliveryUnknownRetryAfterMs ?? inbox.retryMaxMs,
        publicationTracker: options.publicationTracker?.(`message-${options.publicationMessageIndex || 0}:dice`),
      });
      const result = await sendWithGroupRateLimit(
        chatId,
        () => sendWithMissingReplyFallback(sendOnce, 'sendDice', params, { log: console.log, shouldSend: options.shouldSend }),
        {
          log: console.log,
          shouldSend: options.shouldSend,
          rateLimitedGroupIds: [...RATE_LIMITED_GROUPS],
          ...(RATE_LIMIT_STATE_DIR ? { stateDir: RATE_LIMIT_STATE_DIR } : {}),
        },
      );
      if (!result?.skipped) recordOutboundAck(chatId, 'sendDice', result, updateIds, deliveryKey);
      return !result?.skipped;
    }
    const parts = splitTelegramText(safeText);
    if (requireMessageReceipt && !parts.length) return false;
    for (const [partIndex, partText] of parts.entries()) {
      const deliveryKey = makeDeliveryKey(
        'sendMessage',
        chatId,
        replyToMessageId,
        safeText,
        `part-${partIndex}`,
        options.deliveryKey,
      );
      if (updateIds.length && updateIds.every((id) => inbox.isDelivered(id, deliveryKey))) continue;
      const params = { chat_id: chatId, text: partText };
      if (partIndex === 0 && replyToMessageId) params.reply_parameters = buildReplyParameters(replyToMessageId);
      const sendOnce = createTrackedTelegramMutationSender({
        sendOnce: sendTransport,
        inbox,
        updateIds,
        deliveryKey,
        chatId,
        retryAfterMs: options.deliveryUnknownRetryAfterMs ?? inbox.retryMaxMs,
        publicationTracker: options.publicationTracker?.(`message-${options.publicationMessageIndex || 0}:part-${partIndex}`),
      });
      const result = await sendWithGroupRateLimit(
        chatId,
        () => sendWithMissingReplyFallback(sendOnce, 'sendMessage', params, { log: console.log, shouldSend: options.shouldSend }),
        {
          log: console.log,
          shouldSend: options.shouldSend,
          rateLimitedGroupIds: [...RATE_LIMITED_GROUPS],
          ...(RATE_LIMIT_STATE_DIR ? { stateDir: RATE_LIMIT_STATE_DIR } : {}),
        },
      );
      if (result?.skipped) return false;
      recordOutboundAck(chatId, 'sendMessage', result, updateIds, deliveryKey);
    }
    return true;
  }

  async function sendPublicationDocument(chatId, artifact, options) {
    const params = { chat_id: chatId, document: { artifactRef: artifact.artifactRef,
      sha256: artifact.sha256, bytes: artifact.bytes, fileName: artifact.fileName } };
    const sendOnce = createTrackedTelegramMutationSender({ sendOnce: (method, data) => tg(method, data, artifact, false,
      { shouldSend: options.shouldSend }),
      inbox, updateIds: [], deliveryKey: `${options.deliveryKey}:artifact:${artifact.artifactRef}`, chatId,
      publicationTracker: options.tracker });
    const result = await sendWithGroupRateLimit(chatId, () => sendOnce('sendDocument', params), {
      log: console.log, shouldSend: options.shouldSend, rateLimitedGroupIds: [...RATE_LIMITED_GROUPS],
      ...(RATE_LIMIT_STATE_DIR ? { stateDir: RATE_LIMIT_STATE_DIR } : {}) });
    return !result?.skipped;
  }
  return { sendMessage, sendPublicationDocument, splitTelegramText };
}

module.exports = { createOutboundMessages, splitTelegramText };

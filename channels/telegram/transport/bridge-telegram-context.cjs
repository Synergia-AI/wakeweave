// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../../core/contracts/runtime-identity.cjs');
const { canonicalTelegramEntityId } = require('../../../memory/semantic/semantic-memory-entities.js');
const { DM_NATURAL_TEXT_V1 } = require('../../../core/turn/response-contracts.js');

// Each message keeps its original Telegram identity, timestamp and reply target.
function createTelegramContext({ FAMILY_GROUPS, PRIVATE_USERS, getBotId }) {
  function buildEngineRequestContext(context = {}) {
    const chatId = context.chatId === undefined || context.chatId === null ? null : String(context.chatId);
    const isGroup = Boolean(context.isGroup);
    return {
      source: 'telegram',
      trustZone: isGroup ? (FAMILY_GROUPS.has(chatId) ? 'family_group' : 'external_group') : 'dm',
      chatId,
      senderId: context.senderId === undefined || context.senderId === null ? null : String(context.senderId),
      senderIsBot: Boolean(context.senderIsBot),
      groupOwnerToolRequest: Boolean(context.groupOwnerToolRequest),
      sourceMessageId: context.sourceMessageId === undefined || context.sourceMessageId === null ? null : String(context.sourceMessageId),
      causalIds: Array.isArray(context.causalIds)
        ? context.causalIds
        : (context.updateId === undefined || context.updateId === null ? [] : [context.updateId]),
      hubContext: isGroup ? `group:telegram:${chatId}` : 'dm',
      // 私聊默认挂自然语言契约——模型被群聊历史里的 replies JSON
      // 带偏、在私聊里输出 {"replies":[]} 当沉默时，engine 侧纠正循环会自动
      // 让它按私聊契约回到自然语言，避免把群聊 JSON 直接投递给用户。
      responseContract: context.responseContract || (isGroup ? null : DM_NATURAL_TEXT_V1),
      allowedReplyToMessageIds: context.allowedReplyToMessageIds || [],
      historyUserText: context.historyUserText || null,
      controlTokensEstimate: Number(context.controlTokensEstimate) || 0,
      payloadTokensEstimate: Number(context.payloadTokensEstimate) || 0,
      semanticMessages: Array.isArray(context.semanticMessages) ? context.semanticMessages : [],
      // 显示用来源标签（窗口页/终端），不参与生成
      chatTitle: context.chatTitle || '',
      senderName: context.senderName || '',
    };
  }

  function telegramSemanticEntityId(senderId) {
    const id = String(senderId || '');
    if (PRIVATE_USERS.has(id)) return runtimeName('ownerKey');
    if (id && id === String(getBotId() || '')) return runtimeName('agentKey');
    const canonical = canonicalTelegramEntityId(id);
    if (canonical) return canonical;
    return id ? `telegram-user:${id}` : null;
  }

  function telegramSemanticMessages(msg, rawText, images = [], updateId = null) {
    const chatId = String(msg?.chat?.id || '');
    if (!chatId || !msg?.message_id) return [];
    const toSemantic = (source, text, attachmentRefs = [], archiveSuffix = '') => {
      const senderId = String(source?.from?.id || '');
      const senderDisplayName = [
        source?.from?.first_name,
        source?.from?.last_name,
      ].filter(Boolean).join(' ') || source?.from?.username || senderId || 'unknown';
      return {
        messageId: `telegram:${chatId}:${source.message_id}`,
        senderId: senderId || null,
        senderEntityId: telegramSemanticEntityId(senderId),
        senderDisplayName,
        senderIsBot: Boolean(source?.from?.is_bot),
        sentAt: source?.date
          ? new Date(Number(source.date) * 1000).toISOString()
          : new Date().toISOString(),
        replyToMessageId: source?.reply_to_message?.message_id
          ? `telegram:${chatId}:${source.reply_to_message.message_id}`
          : null,
        replyTargetAvailable: !source?.reply_to_message?.message_id,
        text: String(text ?? ''),
        archiveRef: `telegram-live:${updateId ?? source.message_id}${archiveSuffix}`,
        attachmentRefs,
        evidenceClass: 'conversation',
      };
    };
    const result = [];
    if (msg.reply_to_message?.message_id) {
      result.push(toSemantic(
        msg.reply_to_message,
        msg.reply_to_message.text || msg.reply_to_message.caption || '',
        [],
        ':reply-target',
      ));
    }
    const current = toSemantic(
      msg,
      rawText,
      images.map((image) => String(image.path || '')).filter(Boolean),
    );
    if (current.replyToMessageId) {
      current.replyTargetAvailable = result.some(
        (candidate) => candidate.messageId === current.replyToMessageId,
      );
    }
    result.push(current);
    return result;
  }
  return { buildEngineRequestContext, telegramSemanticMessages };
}
module.exports = { createTelegramContext };

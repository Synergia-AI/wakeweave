// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const TRUST_ZONES = new Set(['dm', 'terminal', 'family_group', 'external_group', 'trusted_local']);
const { carryHeartbeatContext } = require('./heartbeat-context');
const { RESPONSE_CONTRACTS, TG_GROUP_REPLIES_V1 } = require('./response-contracts.js');

function normalizeSemanticMessages(value) {
  if (value === null || value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) throw new Error('semanticMessages 必须是数组');
  return Object.freeze(value.slice(0, 100).map((message, index) => {
    if (!message || typeof message !== 'object') {
      throw new Error(`semanticMessages[${index}] 不是对象`);
    }
    const messageId = String(message.messageId || '').trim();
    const text = String(message.text ?? '');
    const sentAtValue = message.sentAt || new Date().toISOString();
    const sentAt = new Date(sentAtValue);
    if (!messageId) throw new Error(`semanticMessages[${index}] 缺少 messageId`);
    if (text.length > 30_000) {
      throw new Error(`semanticMessages[${index}] text 超过 30000 字符`);
    }
    if (Number.isNaN(sentAt.getTime())) {
      throw new Error(`semanticMessages[${index}] sentAt 不是合法时间`);
    }
    return Object.freeze({
      messageId,
      senderId: message.senderId === null || message.senderId === undefined
        ? null
        : String(message.senderId),
      senderEntityId: message.senderEntityId
        ? String(message.senderEntityId)
        : null,
      senderDisplayName: String(
        message.senderDisplayName || message.senderName || message.senderId || 'unknown',
      ),
      senderIsBot: Boolean(message.senderIsBot),
      sentAt: sentAt.toISOString(),
      replyToMessageId: message.replyToMessageId === null
        || message.replyToMessageId === undefined
        ? null
        : String(message.replyToMessageId),
      replyTargetAvailable: message.replyTargetAvailable !== false,
      text,
      archiveRef: String(message.archiveRef || ''),
      attachmentRefs: Object.freeze(
        (Array.isArray(message.attachmentRefs) ? message.attachmentRefs : [])
          .slice(0, 16)
          .map(String),
      ),
    });
  }));
}

function normalizeRequestContext(value = {}, { allowLegacy = true } = {}) {
  const source = String(value.source || '').trim().toLowerCase();
  let trustZone = String(value.trustZone || '').trim().toLowerCase();

  if (!trustZone && allowLegacy) trustZone = source === 'terminal' ? 'terminal' : 'trusted_local';
  if (!TRUST_ZONES.has(trustZone)) throw new Error(`无效 request trustZone: ${trustZone || '（缺失）'}`);

  const isGroup = trustZone === 'family_group' || trustZone === 'external_group';
  const chatId = value.chatId === null || value.chatId === undefined ? null : String(value.chatId);
  const senderId = value.senderId === null || value.senderId === undefined ? null : String(value.senderId);
  // Rewind：私聊消息的 Telegram message_id，跟 causalIds（update_id，
  // 幂等去重用）是两件不同的事——编辑消息时 Telegram 发一个新 update_id 但
  // message_id 不变，rewind 要靠 message_id 才能认出"这是哪条消息的回答"。
  const sourceMessageId = value.sourceMessageId === null || value.sourceMessageId === undefined
    ? null
    : (String(value.sourceMessageId).trim() || null);
  const causalIds = [...new Set(
    (Array.isArray(value.causalIds) ? value.causalIds : (value.causalId === undefined ? [] : [value.causalId]))
      .map((id) => String(id).trim())
      .filter(Boolean),
  )].slice(0, 100);
  const responseContract = value.responseContract === null || value.responseContract === undefined
    ? null
    : String(value.responseContract).trim();
  if (responseContract && !RESPONSE_CONTRACTS.has(responseContract)) {
    throw new Error(`无效 response contract: ${responseContract}`);
  }
  const allowedReplyToMessageIds = [...new Set(
    (Array.isArray(value.allowedReplyToMessageIds) ? value.allowedReplyToMessageIds : [])
      .map(Number)
      .filter((id) => Number.isSafeInteger(id) && id > 0),
  )].slice(0, 100);
  // allowedReplyToMessageIds 只有群回复契约需要（dm_natural_text_v1 是纯格式契约，
  // 没有可引用的消息编号概念）
  if (responseContract === TG_GROUP_REPLIES_V1 && allowedReplyToMessageIds.length === 0) {
    throw new Error(`response contract ${responseContract} 缺少 allowedReplyToMessageIds`);
  }
  let hubContext = String(value.hubContext || '').trim().toLowerCase();

  if (!hubContext) {
    if (isGroup) {
      if (!chatId) throw new Error('群请求缺少 chatId，无法建立 fail-closed Hub context');
      hubContext = `group:telegram:${chatId}`;
    } else if (trustZone === 'dm' || trustZone === 'terminal' || trustZone === 'trusted_local') {
      hubContext = 'dm';
    }
  }

  if (isGroup && hubContext !== `group:telegram:${chatId}`) {
    throw new Error('群请求的 Hub context 与 chatId 不一致');
  }
  if (!isGroup && hubContext !== 'dm') {
    throw new Error(`${trustZone} 请求只能使用 dm Hub context`);
  }
  const historyUserText = value.historyUserText === null || value.historyUserText === undefined
    ? null
    : String(value.historyUserText);
  const controlTokensEstimate = Math.max(0, Number(value.controlTokensEstimate) || 0);
  const payloadTokensEstimate = Math.max(0, Number(value.payloadTokensEstimate) || 0);
  const semanticMessages = normalizeSemanticMessages(value.semanticMessages);
  // 单独传本轮检索词可以避免用整段消息召回。未传时沿用本轮原文，null 表示跳过召回。
  const recallQuery = value.recallQuery === null ? null
    : typeof value.recallQuery === 'string' && value.recallQuery.trim() ? value.recallQuery.slice(0, 2000) : undefined;
  // 给终端/窗口显示用的来源标签（群名、发送者显示名）。纯展示元数据，
  // 不进提示词、不进历史；缺省空串，老调用方不传也不受影响
  const chatTitle = value.chatTitle === null || value.chatTitle === undefined ? '' : String(value.chatTitle).slice(0, 200);
  const senderName = value.senderName === null || value.senderName === undefined ? '' : String(value.senderName).slice(0, 200);

  return Object.freeze(carryHeartbeatContext(value, {
    source: source || (trustZone === 'terminal' ? 'terminal' : 'unknown'),
    trustZone,
    isGroup,
    chatId,
    senderId,
    senderIsBot: Boolean(value.senderIsBot),
    groupOwnerToolRequest: isGroup && value.groupOwnerToolRequest === true,
    sourceMessageId,
    causalIds,
    hubContext,
    toolsAllowed: !isGroup || value.groupOwnerToolRequest === true,
    responseContract,
    allowedReplyToMessageIds,
    historyUserText,
    controlTokensEstimate,
    payloadTokensEstimate,
    semanticMessages,
    chatTitle,
    senderName,
    ...(recallQuery !== undefined ? { recallQuery } : {}),
  }));
}

module.exports = { TRUST_ZONES, normalizeRequestContext, normalizeSemanticMessages };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { estimateTokens, tokenWeightQuarters } = require('../text/token-estimate.js');

// 生产群聊轮不总是带 groupIngress。把整轮标为用户发言会使写卡模型把其他群友的话错记给用户。
// 群聊轮的认法：显式 groupIngress、来源 chatId 是群（负号开头），或正文是群聊批次头。
function isGroupFoldRound(round) {
  if (round?.groupIngress === true) return true;
  const chatIds = round?.provenance?.chatIds;
  if (Array.isArray(chatIds) && chatIds.some((id) => String(id).startsWith('-'))) return true;
  return typeof round?.user === 'string' && round.user.startsWith('【Telegram 群聊');
}

function transcriptRawMessages(values) {
  if (!Array.isArray(values)) return [];
  return values
    .filter((message) => message && typeof message === 'object')
    .map((message) => ({
      messageId: message.messageId == null ? null : String(message.messageId),
      conversationId: message.conversationId == null ? null : String(message.conversationId),
      channel: message.channel == null ? null : String(message.channel),
      chatId: message.chatId == null ? null : String(message.chatId),
      senderId: message.senderId == null ? null : String(message.senderId),
      senderEntityId: message.senderEntityId == null ? null : String(message.senderEntityId),
      senderDisplayName: message.senderDisplayName == null
        ? null
        : String(message.senderDisplayName),
      senderIsBot: message.senderIsBot === true,
      sentAt: message.sentAt == null ? null : String(message.sentAt),
      replyToMessageId: message.replyToMessageId == null
        ? null
        : String(message.replyToMessageId),
      replyTargetAvailable: message.replyTargetAvailable === true,
      text: String(message.text || ''),
      archiveRef: message.archiveRef == null ? null : String(message.archiveRef),
      ingestionCursor: message.ingestionCursor == null
        ? null
        : String(message.ingestionCursor),
      attachmentRefs: Array.isArray(message.attachmentRefs)
        ? message.attachmentRefs.map(String).filter(Boolean)
        : [],
      evidenceClass: message.evidenceClass === 'control' ? 'control' : 'conversation',
    }));
}

function projectRound(userText, assistantText, turnAt, metadata = {}) {
  const causalIds = Array.isArray(metadata.causalIds) ? metadata.causalIds.map(String) : [];
  return {
    user: String(userText || ''),
    assistant: String(assistantText || ''),
    ts: turnAt || new Date().toISOString(),
    ...(metadata.ingressOnly === true ? { ingressOnly: true } : {}),
    ...(metadata.groupIngress === true ? { groupIngress: true } : {}),
    ...(metadata.heartbeat ? { heartbeat: structuredClone(metadata.heartbeat) } : {}),
    ...(metadata.publication ? { publication: structuredClone(metadata.publication) } : {}),
    ...(causalIds.length ? { causalIds } : {}),
    ...(metadata.sourceMessageId ? { sourceMessageId: String(metadata.sourceMessageId) } : {}),
    ...(metadata.semanticPacketId
      ? { semanticPacketId: String(metadata.semanticPacketId) }
      : {}),
    ...(Array.isArray(metadata.semanticRawMessages) && metadata.semanticRawMessages.length
      ? { semanticRawMessages: transcriptRawMessages(metadata.semanticRawMessages) }
      : {}),
    ...(metadata.completion ? { completion: metadata.completion } : {}),
    ...(Array.isArray(metadata.outputRoutes) ? { outputRoutes: metadata.outputRoutes } : {}),
    provenance: metadata.provenance || {
      trustZones: metadata.trustZone ? [String(metadata.trustZone)] : [],
      chatIds: metadata.chatId ? [String(metadata.chatId)] : [],
      senderIds: metadata.senderId ? [String(metadata.senderId)] : [],
    },
  };
}

module.exports = {
  isGroupFoldRound,
  transcriptRawMessages,
  estimateTokens,
  tokenWeightQuarters,
  projectRound,
};

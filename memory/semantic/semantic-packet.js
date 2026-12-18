// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const crypto = require('node:crypto');
const {
  sha256Text,
} = require('./semantic-memory-validators.js');

const PIPELINE_VERSION = 'semantic-memory-v1';

function stableHash(value, length = 32) {
  return crypto.createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value), 'utf8')
    .digest('hex')
    .slice(0, length);
}

function parseIso(value, field) {
  const text = String(value || '');
  if (!text || Number.isNaN(Date.parse(text))) {
    throw new Error(`${field} 不是合法 ISO 时间`);
  }
  return new Date(text).toISOString();
}

function normalizeRawMessage(message, index = 0) {
  if (!message || typeof message !== 'object') {
    throw new Error(`rawMessages[${index}] 不是对象`);
  }
  const text = String(message.text ?? '');
  const messageId = String(message.messageId || '');
  const conversationId = String(message.conversationId || '');
  const senderEntityId = String(message.senderEntityId || '');
  if (!messageId || !conversationId || !senderEntityId) {
    throw new Error(`rawMessages[${index}] 缺少 messageId/conversationId/senderEntityId`);
  }
  const expectedHash = sha256Text(text);
  if (message.textSha256 && String(message.textSha256) !== expectedHash) {
    throw new Error(`rawMessages[${index}] textSha256 不匹配`);
  }
  return {
    messageId,
    conversationId,
    channel: String(message.channel || 'session'),
    chatId: message.chatId == null ? null : String(message.chatId),
    senderEntityId,
    senderDisplayName: String(message.senderDisplayName || senderEntityId),
    sentAt: parseIso(message.sentAt, `rawMessages[${index}].sentAt`),
    replyToMessageId: message.replyToMessageId == null
      ? null
      : String(message.replyToMessageId),
    replyTargetAvailable: message.replyTargetAvailable !== false,
    text,
    textSha256: expectedHash,
    archiveRef: String(message.archiveRef || ''),
    ingestionCursor: String(message.ingestionCursor ?? messageId),
    tombstone: message.tombstone === true,
    attachmentRefs: Array.isArray(message.attachmentRefs)
      ? message.attachmentRefs.map(String)
      : [],
    evidenceClass: message.evidenceClass === 'control' ? 'control' : 'conversation',
  };
}

function createSemanticPacket({
  rawMessages,
  source,
  cursorStart = null,
  cursorEnd = null,
  packetId = null,
} = {}) {
  const conversationMessages = Array.isArray(rawMessages)
    ? rawMessages.filter((message) => message?.evidenceClass !== 'control')
    : [];
  if (conversationMessages.length === 0) {
    throw new Error('semantic packet 至少需要一条 raw message');
  }
  const normalized = conversationMessages.map(normalizeRawMessage);
  const conversations = new Set(normalized.map((message) => message.conversationId));
  if (conversations.size !== 1) {
    throw new Error('semantic packet 不允许跨 conversation');
  }
  const sourceName = String(source || normalized[0].channel || 'session');
  const stablePayload = normalized.map((message) => ({
    messageId: message.messageId,
    textSha256: message.textSha256,
    ingestionCursor: message.ingestionCursor,
  }));
  const resolvedPacketId = packetId || `packet:${stableHash({
    source: sourceName,
    conversationId: normalized[0].conversationId,
    messages: stablePayload,
  })}`;
  return {
    schemaVersion: 1,
    packetId: resolvedPacketId,
    source: sourceName,
    conversationId: normalized[0].conversationId,
    cursorStart: cursorStart ?? normalized[0].ingestionCursor,
    cursorEnd: cursorEnd ?? normalized.at(-1).ingestionCursor,
    rawMessages: normalized,
    rawMessageCount: normalized.length,
    rawDigest: stableHash(stablePayload, 64),
    occurredFrom: normalized[0].sentAt,
    occurredTo: normalized.at(-1).sentAt,
  };
}

function semanticPromptPayload(packet, entities, partialReview = null) {
  return {
    pipelineVersion: PIPELINE_VERSION,
    packetId: packet.packetId,
    entities,
    rawMessages: packet.rawMessages,
    ...(partialReview ? { partialReview } : {}),
  };
}

function canonicalizeRawSenderEntities(rawMessages, sourceEntities, canonicalEntities) {
  const sourceById = new Map(
    (sourceEntities || []).map((entity) => [String(entity.entityId || ''), entity]),
  );
  const canonicalIds = new Set(
    (canonicalEntities || []).map((entity) => String(entity.entityId || '')),
  );
  return (rawMessages || []).map((message) => {
    const senderEntityId = String(message?.senderEntityId || '');
    const canonicalEntityId = String(
      sourceById.get(senderEntityId)?.canonicalEntityId || '',
    );
    if (!canonicalEntityId) return message;
    if (!canonicalIds.has(canonicalEntityId)) {
      throw new Error(
        `raw sender alias ${senderEntityId} 指向未注册 canonical entity ${canonicalEntityId}`,
      );
    }
    return { ...message, senderEntityId: canonicalEntityId };
  });
}

module.exports = {
  PIPELINE_VERSION,
  stableHash,
  parseIso,
  normalizeRawMessage,
  createSemanticPacket,
  semanticPromptPayload,
  canonicalizeRawSenderEntities,
};

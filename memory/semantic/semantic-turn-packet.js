// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');

const { createHash } = require('node:crypto');
const { heartbeatRuntime } = require('../../core/turn/heartbeat-context');
const { heartbeatProjection } = require('../../core/history/round-context-projection');
const { parseHeartbeatActions, heartbeatMetadata } = require('../../heartbeat/round/heartbeat-contract');
const { parseRepliesShape } = require('../../core/turn/response-contracts.js');
const { createSemanticPacket } = require('./semantic-packet.js');

function resolveSemanticUserEntity(context, ownerIds, entityResolver) {
  if (context.trustZone === 'terminal' || context.trustZone === 'trusted_local') {
    return runtimeName('ownerKey');
  }
  if (context.senderId && ownerIds.has(String(context.senderId))) return runtimeName('ownerKey');
  const canonical = entityResolver.canonicalTelegramEntityId(context.senderId);
  if (canonical) return canonical;
  return context.senderId ? `telegram-user:${context.senderId}` : null;
}

function buildSemanticTurnPacket(context, userText, assistantText, { conversationId, resolveUserEntity }) {
  const runtime = heartbeatRuntime(context);
  if (runtime) {
    const heartbeat = heartbeatMetadata(parseHeartbeatActions(assistantText, context), runtime.runId, runtime);
    const projection = heartbeatProjection({ heartbeat });
    return createSemanticPacket({ source: 'heartbeat', rawMessages: [{
      messageId: `heartbeat:${runtime.runId}:${runtimeName('agentKey')}`, conversationId: conversationId,
      channel: 'heartbeat', chatId: null, senderEntityId: runtimeName('agentKey'), senderId: null,
      senderDisplayName: runtimeName('agentDisplay'), senderIsBot: true, sentAt: new Date().toISOString(),
      replyToMessageId: null, replyTargetAvailable: true, text: projection.text,
      archiveRef: `transcript:heartbeat:${runtime.runId}`, ingestionCursor: runtime.runId,
      attachmentRefs: [], evidenceClass: 'conversation',
    }] });
  }
  const rawMessages = context.semanticMessages.map((message) => ({
    ...message,
    evidenceClass: message.evidenceClass === 'control' ? 'control' : 'conversation',
    conversationId: conversationId,
    channel: context.source,
    chatId: context.chatId,
    ingestionCursor: message.messageId,
  }));
  if (rawMessages.length === 0) {
    const requestKey = context.causalIds.length
      ? context.causalIds.join(',')
      : createHash('sha256').update(String(userText), 'utf8').digest('hex').slice(0, 24);
    rawMessages.push({
      messageId: `request:${context.source}:${requestKey}`,
      conversationId: conversationId,
      channel: context.source,
      chatId: context.chatId,
      senderEntityId: resolveUserEntity(context),
      senderId: context.senderId,
      senderDisplayName: resolveUserEntity(context) === runtimeName('ownerKey')
        ? runtimeName('ownerDisplay')
        : (context.senderId || 'trusted-local-user'),
      senderIsBot: context.senderIsBot,
      sentAt: new Date().toISOString(),
      replyToMessageId: null,
      replyTargetAvailable: true,
      text: String(userText),
      archiveRef: `transcript:request:${requestKey}`,
      ingestionCursor: `request:${requestKey}`,
      attachmentRefs: [],
      evidenceClass: 'conversation',
    });
  }
  const assistantBaseKey = context.causalIds.length
    ? context.causalIds.join(',')
    : createHash('sha256')
      .update(`${userText}\0${assistantText}`, 'utf8')
      .digest('hex')
      .slice(0, 24);
  const parsedReplies = context.isGroup ? parseRepliesShape(assistantText) : null;
  const replies = parsedReplies?.replies?.length
    ? parsedReplies.replies
    : [{ text: String(assistantText), replyToMessageId: null }];
  const rawIds = new Set(rawMessages.map((message) => String(message.messageId)));
  const privateReplyToMessageId = !context.isGroup
    ? String(rawMessages.at(-1)?.messageId || '')
    : '';
  for (const [index, reply] of replies.entries()) {
    const replyToMessageId = (
      reply.replyToMessageId && context.chatId
        ? `telegram:${context.chatId}:${reply.replyToMessageId}`
        : privateReplyToMessageId
    ) || null;
    rawMessages.push({
      messageId: `assistant:${createHash('sha256')
        .update(`${assistantBaseKey}\0${index}\0${reply.text}`, 'utf8')
        .digest('hex')
        .slice(0, 32)}`,
      conversationId: conversationId,
      channel: context.source,
      chatId: context.chatId,
      senderEntityId: runtimeName('agentKey'),
      senderDisplayName: runtimeName('agentDisplay'),
      senderIsBot: true,
      sentAt: new Date().toISOString(),
      replyToMessageId,
      replyTargetAvailable: !replyToMessageId || rawIds.has(replyToMessageId),
      text: String(reply.text || ''),
      archiveRef: `transcript:assistant:${assistantBaseKey}`,
      ingestionCursor: `assistant:${assistantBaseKey}:${index}`,
      attachmentRefs: [],
      evidenceClass: 'conversation',
    });
  }
  return createSemanticPacket({
    source: context.source,
    rawMessages,
  });
}

module.exports = { buildSemanticTurnPacket, resolveSemanticUserEntity };

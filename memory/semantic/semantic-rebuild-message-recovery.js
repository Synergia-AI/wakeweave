// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');

// Resolve historical source turns into exact raw message evidence.
const { createSemanticPacket, stableHash } = require('./semantic-memory-pipeline.js');
const { parseRepliesShape } = require('../../core/turn/response-contracts.js');
const { canonicalTelegramEntityId } = require('./semantic-memory-entities.js');
const { effectiveTranscriptTurns, telegramUpdateMap } = require('./semantic-rebuild-source-journals.js');

function messageText(message) {
  return String(message?.text ?? message?.caption ?? '');
}

function attachmentRefs(message) {
  const refs = [];
  for (const photo of message?.photo || []) {
    if (photo?.file_unique_id) refs.push(`telegram-photo:${photo.file_unique_id}`);
    else if (photo?.file_id) refs.push(`telegram-photo-file:${photo.file_id}`);
  }
  for (const field of ['document', 'video', 'animation', 'audio', 'voice', 'video_note', 'sticker']) {
    const attachment = message?.[field];
    if (!attachment) continue;
    if (attachment.file_unique_id) refs.push(`telegram-${field}:${attachment.file_unique_id}`);
    else if (attachment.file_id) refs.push(`telegram-${field}-file:${attachment.file_id}`);
  }
  return [...new Set(refs)];
}

function senderEntityId(message, ownerIds) {
  const senderId = String(message?.from?.id || '');
  if (ownerIds.has(senderId)) return runtimeName('ownerKey');
  const canonical = canonicalTelegramEntityId(senderId);
  if (canonical) return canonical;
  return senderId
    ? `telegram-user:${senderId}`
    : `unresolved-telegram-actor:${stableHash({
      name: message?.from?.first_name || message?.from?.username || 'unknown',
    }, 20)}`;
}

function telegramRawMessage(message, {
  updateId,
  ownerIds,
  conversationId,
  archiveSuffix = '',
} = {}) {
  const chatId = String(message?.chat?.id || '');
  const senderId = String(message?.from?.id || '');
  const senderDisplayName = [
    message?.from?.first_name,
    message?.from?.last_name,
  ].filter(Boolean).join(' ') || message?.from?.username || senderId || 'unknown';
  return {
    messageId: `telegram:${chatId || 'unknown'}:${message.message_id}`,
    conversationId,
    channel: 'telegram',
    chatId: chatId || null,
    senderEntityId: senderEntityId(message, ownerIds),
    senderId: senderId || null,
    senderDisplayName,
    senderIsBot: Boolean(message?.from?.is_bot),
    sentAt: message?.date
      ? new Date(Number(message.date) * 1000).toISOString()
      : new Date(0).toISOString(),
    replyToMessageId: message?.reply_to_message?.message_id
      ? `telegram:${chatId || 'unknown'}:${message.reply_to_message.message_id}`
      : null,
    replyTargetAvailable: !message?.reply_to_message?.message_id,
    text: messageText(message),
    archiveRef: `telegram-live:update:${updateId}${archiveSuffix}`,
    ingestionCursor: `telegram:${updateId}:${message.message_id}`,
    attachmentRefs: attachmentRefs(message),
  };
}

function transcriptRawUser(turn, {
  ownerIds,
  conversationId,
} = {}) {
  const senderId = String(turn.senderId || '');
  const trustedOwner = turn.trustZone === 'dm'
    ? ownerIds.has(senderId)
    : ['terminal', 'trusted_local'].includes(turn.trustZone);
  return {
    messageId: `transcript:user:${stableHash({
      line: turn.transcriptLine,
      user: turn.user,
    })}`,
    conversationId,
    channel: String(turn.source || 'transcript'),
    chatId: turn.chatId == null ? null : String(turn.chatId),
    senderEntityId: trustedOwner
      ? runtimeName('ownerKey')
      : `unresolved-transcript-actor:${stableHash({
        senderId,
        trustZone: turn.trustZone,
        line: turn.transcriptLine,
      }, 20)}`,
    senderDisplayName: trustedOwner ? runtimeName('ownerDisplay') : (senderId || 'unresolved transcript actor'),
    sentAt: new Date(turn.at || 0).toISOString(),
    replyToMessageId: null,
    replyTargetAvailable: false,
    text: String(turn.user || ''),
    archiveRef: `transcript:line:${turn.transcriptLine}`,
    ingestionCursor: `transcript:${turn.transcriptLine}:user`,
    attachmentRefs: [],
  };
}

function assistantRawMessages(turn, userMessages, conversationId) {
  const parsed = parseRepliesShape(turn.assistant);
  const replies = parsed?.replies?.length
    ? parsed.replies
    : [{ text: String(turn.assistant || ''), replyToMessageId: null }];
  const userIds = new Set(userMessages.map((message) => message.messageId));
  return replies.map((reply, index) => {
    const replyToMessageId = reply.replyToMessageId && turn.chatId
      ? `telegram:${turn.chatId}:${reply.replyToMessageId}`
      : null;
    return {
      messageId: `transcript:assistant:${stableHash({
        line: turn.transcriptLine,
        index,
        text: reply.text,
      })}`,
      conversationId,
      channel: String(turn.source || 'transcript'),
      chatId: turn.chatId == null ? null : String(turn.chatId),
      senderEntityId: runtimeName('agentKey'),
      senderDisplayName: runtimeName('agentDisplay'),
      sentAt: new Date(turn.at || 0).toISOString(),
      replyToMessageId,
      replyTargetAvailable: !replyToMessageId || userIds.has(replyToMessageId),
      text: String(reply.text || ''),
      archiveRef: `transcript:line:${turn.transcriptLine}:assistant`,
      ingestionCursor: `transcript:${turn.transcriptLine}:assistant:${index}`,
      attachmentRefs: [],
    };
  });
}

function turnRawMessages(turn, updateMap, {
  ownerIds,
  conversationId,
} = {}) {
  const rawMessages = [];
  const seen = new Set();
  const gaps = [];
  const add = (message) => {
    if (!message?.messageId || seen.has(message.messageId)) return;
    seen.add(message.messageId);
    rawMessages.push(message);
  };
  for (const causalId of turn.causalIds || []) {
    const record = updateMap.get(String(causalId));
    const update = record?.update;
    const message = update?.message || update?.edited_message || update?.channel_post;
    if (!message) {
      gaps.push({
        code: 'TELEGRAM_UPDATE_MISSING',
        causalId: String(causalId),
        transcriptLine: turn.transcriptLine,
      });
      continue;
    }
    if (message.reply_to_message?.message_id) {
      add(telegramRawMessage(message.reply_to_message, {
        updateId: causalId,
        ownerIds,
        conversationId,
        archiveSuffix: ':reply-target',
      }));
    }
    const current = telegramRawMessage(message, {
      updateId: causalId,
      ownerIds,
      conversationId,
    });
    if (current.replyToMessageId) {
      current.replyTargetAvailable = seen.has(current.replyToMessageId);
    }
    add(current);
  }
  if (rawMessages.length === 0) {
    add(transcriptRawUser(turn, { ownerIds, conversationId }));
    gaps.push({
      code: 'TRANSCRIPT_ONLY_SOURCE',
      transcriptLine: turn.transcriptLine,
      trustZone: turn.trustZone || null,
    });
  }
  rawMessages.push(...assistantRawMessages(turn, rawMessages, conversationId));
  return { rawMessages, gaps };
}

function buildTurnPackets({
  transcriptFile,
  telegramFile,
  ownerIds = [],
  conversationId = runtimeName('mainConversationId'),
} = {}) {
  const ownerSet = new Set(ownerIds.map(String));
  const transcript = effectiveTranscriptTurns(transcriptFile);
  const telegram = telegramUpdateMap(telegramFile);
  const packets = [];
  const gaps = [];
  for (const turn of transcript.turns) {
    const rebuilt = turnRawMessages(turn, telegram.updates, {
      ownerIds: ownerSet,
      conversationId,
    });
    gaps.push(...rebuilt.gaps);
    const packet = createSemanticPacket({
      source: turn.source || 'transcript',
      rawMessages: rebuilt.rawMessages,
    });
    packets.push({
      ...packet,
      rebuild: {
        turnKeys: [turn.rebuildKey],
        transcriptLines: [turn.transcriptLine],
        causalIds: (turn.causalIds || []).map(String),
        evidenceScope: rebuilt.gaps.length
          ? 'partial-or-transcript-only'
          : 'telegram-and-transcript',
      },
    });
  }
  return {
    packets,
    gaps,
    transcript,
    telegram,
  };
}

module.exports = { assistantRawMessages, buildTurnPackets, telegramRawMessage, transcriptRawUser, turnRawMessages };

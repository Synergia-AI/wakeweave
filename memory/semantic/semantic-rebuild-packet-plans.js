// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// Combine turns into packets and mechanically validate their evidence.
const { createSemanticPacket } = require('./semantic-memory-pipeline.js');
const { validateRawMessages } = require('./semantic-memory-validators.js');

function coalescePackets(packets, {
  maxTurns = 8,
  maxMessages = 32,
  maxChars = 24_000,
} = {}) {
  const result = [];
  let batch = [];
  let ids = new Set();
  let chars = 0;
  const flush = () => {
    if (!batch.length) return;
    const rawMessages = [];
    const seen = new Set();
    for (const packet of batch) {
      for (const message of packet.rawMessages) {
        if (seen.has(message.messageId)) continue;
        seen.add(message.messageId);
        rawMessages.push(message);
      }
    }
    const packet = createSemanticPacket({
      source: 'historical-rebuild',
      rawMessages,
    });
    result.push({
      ...packet,
      rebuild: {
        sourcePacketIds: batch.map((item) => item.packetId),
        turnKeys: batch.flatMap((item) => item.rebuild?.turnKeys || []),
        transcriptLines: batch.flatMap((item) => item.rebuild?.transcriptLines || []),
        causalIds: batch.flatMap((item) => item.rebuild?.causalIds || []),
        evidenceScopes: [...new Set(batch.map(
          (item) => item.rebuild?.evidenceScope || 'unknown',
        ))],
      },
    });
    batch = [];
    ids = new Set();
    chars = 0;
  };
  for (const packet of packets) {
    const newMessages = packet.rawMessages.filter((message) => !ids.has(message.messageId));
    const nextChars = newMessages.reduce((sum, message) => sum + message.text.length, 0);
    if (
      batch.length
      && (
        batch.length >= maxTurns
        || ids.size + newMessages.length > maxMessages
        || chars + nextChars > maxChars
      )
    ) flush();
    batch.push(packet);
    newMessages.forEach((message) => ids.add(message.messageId));
    chars += nextChars;
  }
  flush();
  return result;
}

function auditRebuildPackets(packets) {
  const packetIds = new Set();
  const turnKeys = new Set();
  const transcriptLines = new Set();
  const errors = [];
  let rawMessages = 0;
  let maxMessages = 0;
  let maxChars = 0;
  const senderIds = new Set();
  for (const [index, packet] of (packets || []).entries()) {
    if (packetIds.has(packet.packetId)) {
      errors.push({ code: 'DUPLICATE_PACKET_ID', packetId: packet.packetId });
    }
    packetIds.add(packet.packetId);
    for (const turnKey of packet.rebuild?.turnKeys || []) {
      if (turnKeys.has(String(turnKey))) {
        errors.push({ code: 'DUPLICATE_SOURCE_TURN', turnKey });
      }
      turnKeys.add(String(turnKey));
    }
    for (const line of packet.rebuild?.transcriptLines || []) transcriptLines.add(String(line));
    const messages = packet.rawMessages || [];
    rawMessages += messages.length;
    maxMessages = Math.max(maxMessages, messages.length);
    maxChars = Math.max(
      maxChars,
      messages.reduce((sum, message) => sum + String(message.text || '').length, 0),
    );
    messages.forEach((message) => senderIds.add(String(message.senderEntityId || '')));
    const registry = [...new Set(messages.map(
      (message) => String(message.senderEntityId || ''),
    ))].filter(Boolean).map((entityId) => ({ entityId }));
    for (const error of validateRawMessages(messages, registry)) {
      errors.push({
        ...error,
        packetIndex: index,
        packetId: packet.packetId,
      });
      if (errors.length >= 100) break;
    }
    if (errors.length >= 100) break;
    if (new Set(messages.map((message) => message.conversationId)).size !== 1) {
      errors.push({
        code: 'CROSS_CONVERSATION_PACKET',
        packetIndex: index,
        packetId: packet.packetId,
      });
    }
  }
  return {
    schemaVersion: 1,
    passed: errors.length === 0,
    counts: {
      packets: packetIds.size,
      rawMessages,
      sourceTurns: turnKeys.size,
      transcriptLines: transcriptLines.size,
      senderEntities: senderIds.size,
    },
    maxima: {
      messagesPerPacket: maxMessages,
      charsPerPacket: maxChars,
    },
    errors,
  };
}

module.exports = { coalescePackets, auditRebuildPackets };

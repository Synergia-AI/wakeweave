// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { rejectCredentials } = require('../policy/heartbeat-credentials');

function loadClaimArtifact(claim, descriptor) {
  const expected = `${createHash('sha256').update(descriptor.artifactRef).digest('hex')}.bin`;
  if (descriptor.snapshotFileName !== expected || typeof descriptor.fileName !== 'string'
      || !descriptor.fileName || path.basename(descriptor.fileName) !== descriptor.fileName) throw new Error('publication_artifact_descriptor_invalid');
  const directory = path.join(path.dirname(claim.offFile), 'artifacts');
  if (fs.lstatSync(directory).isSymbolicLink()) throw new Error('publication_artifact_directory_invalid');
  const fd = fs.openSync(path.join(directory, expected), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  let bytes;
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('publication_artifact_not_regular');
    bytes = fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
  if (bytes.length !== descriptor.bytes || createHash('sha256').update(bytes).digest('hex') !== descriptor.sha256) {
    throw new Error('publication_artifact_integrity_failed');
  }
  rejectCredentials(bytes.toString('utf8')); rejectCredentials(descriptor.fileName);
  return { ...descriptor, data: bytes };
}

async function sendPublicationWithTelegram({ claim, receipts, sendMessage, sendDocument = null, splitText, check = () => null, onFirstAck = () => {} }) {
  const { effect, attemptId, chatId } = claim;
  const messages = effect.messages || [{ text: effect.text, replyToMessageId: null, replyTargetIsHuman: false }];
  const dice = new Set(['🎲', '🎯', '🏀', '⚽', '🎳', '🎰']);
  const refs = effect.artifactRefs || [];
  const partKeys = messages.flatMap((message, index) => dice.has(message.text.trim())
    ? [`message-${index}:dice`] : splitText(message.text).map((_part, part) => `message-${index}:part-${part}`));
  partKeys.push(...refs.map((_ref, index) => `artifact-${index}`));
  let stopReason = null;
  let checkingArtifact = refs.length > 0;
  try {
    if (refs.length && (typeof sendDocument !== 'function' || !Array.isArray(claim.artifacts)
        || claim.artifacts.length !== refs.length)) throw new Error('publication_artifact_sender_unavailable');
    const artifacts = refs.map((ref, index) => {
      if (claim.artifacts[index].artifactRef !== ref) throw new Error('publication_artifact_reference_mismatch');
      return loadClaimArtifact(claim, claim.artifacts[index]);
    });
    checkingArtifact = false;
    receipts.prepare(effect.effectId, attemptId, partKeys, effect.contentHash, chatId);
    for (const [index, message] of messages.entries()) {
      const sent = await sendMessage(chatId, message.text, message.replyToMessageId, {
        trackDelivery: false, shouldSend: () => !(stopReason = check()), replyTargetIsHuman: message.replyTargetIsHuman,
        deliveryKey: effect.effectId, publicationMessageIndex: index,
        publicationTracker: key => {
          const tracker = receipts.tracker(effect.effectId, attemptId, key);
          if (effect.source !== 'heartbeat' || effect.heartbeatOpening !== true
              || !String(chatId).startsWith('-') || key !== partKeys[0]) return tracker;
          return { ...tracker, ack: (token, result) => {
            tracker.ack(token, result); // Persist the real first-part ACK before opening the conversation.
            onFirstAck(result?.result ?? result);
          } };
        } });
      if (!sent) throw new Error('publication_send_skipped');
    }
    for (const [index, artifact] of artifacts.entries()) {
      const sent = await sendDocument(chatId, artifact, { deliveryKey: effect.effectId,
        shouldSend: () => !(stopReason = check()), tracker: receipts.tracker(effect.effectId, attemptId, `artifact-${index}`) });
      if (!sent) throw new Error('publication_send_skipped');
    }
    return receipts.complete(effect.effectId, attemptId, partKeys);
  } catch (error) {
    if (checkingArtifact) {
      stopReason = error.code === 'ENOENT' ? 'publication_artifact_missing'
        : error.message === 'publication_artifact_integrity_failed' ? error.message : 'publication_artifact_invalid';
    }
    const parts = receipts.attemptParts(effect.effectId, attemptId);
    const noRemoteEffect = parts.every(part => part.status === 'failed');
    const rejection = noRemoteEffect ? parts.find(part => part.httpStatus === 429) || parts.at(-1) : null;
    return { status: noRemoteEffect ? stopReason?.startsWith('held_') ? stopReason : 'failed' : 'delivery_unknown',
      noRemoteEffect, errorCode: stopReason, httpStatus: rejection?.httpStatus ?? null,
      retryAfter: rejection?.retryAfter ?? null };
  }
}

module.exports = { sendPublicationWithTelegram, loadClaimArtifact };

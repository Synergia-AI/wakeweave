// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const crypto = require('node:crypto');

function sha256Text(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function codePoints(value) {
  return Array.from(String(value));
}

function sliceCodePoints(value, start, end) {
  return codePoints(value).slice(start, end).join('');
}

function entityIds(registry) {
  if (Array.isArray(registry)) {
    return new Set(registry.map((entry) => String(entry.entityId)));
  }
  return new Set(Object.keys(registry || {}));
}

function rawMessageMap(rawMessages) {
  return new Map((rawMessages || []).map((message) => [String(message.messageId), message]));
}

function pushError(errors, code, message, details = {}) {
  errors.push({ code, message, ...details });
}

function validateRawMessages(rawMessages, registry) {
  const errors = [];
  const ids = new Set();
  const entities = entityIds(registry);
  for (const [index, message] of (rawMessages || []).entries()) {
    const pointer = `rawMessages[${index}]`;
    if (!message || typeof message !== 'object') {
      pushError(errors, 'SCHEMA-RAW', `${pointer} must be an object`);
      continue;
    }
    const messageId = String(message.messageId || '');
    if (!messageId) pushError(errors, 'SCHEMA-RAW', `${pointer}.messageId is required`);
    if (ids.has(messageId)) {
      pushError(errors, 'P0-EVIDENCE', `duplicate raw message id ${messageId}`, { messageId });
    }
    ids.add(messageId);
    if (!entities.has(String(message.senderEntityId || ''))) {
      pushError(
        errors,
        'P0-ENTITY',
        `${pointer}.senderEntityId is not in registry`,
        { messageId, senderEntityId: message.senderEntityId || null },
      );
    }
    if (typeof message.text !== 'string') {
      pushError(errors, 'SCHEMA-RAW', `${pointer}.text must be a string`, { messageId });
    } else if (message.textSha256 !== sha256Text(message.text)) {
      pushError(errors, 'P0-EVIDENCE', `${pointer}.textSha256 does not match`, { messageId });
    }
    if (message.replyToMessageId) {
      const replyId = String(message.replyToMessageId);
      const sameConversation = (rawMessages || []).some(
        (candidate) => String(candidate.messageId) === replyId,
      );
      if (!sameConversation && message.replyTargetAvailable !== false) {
        pushError(
          errors,
          'P0-EVIDENCE',
          `${pointer}.replyToMessageId is missing from fixture`,
          { messageId, replyToMessageId: replyId },
        );
      }
    }
  }
  return errors;
}

function validateEvidenceSpan(evidence, messages, claimId = null) {
  const errors = [];
  if (!evidence || typeof evidence !== 'object') {
    pushError(errors, 'P0-EVIDENCE', 'evidence must be an object', { claimId });
    return errors;
  }
  const messageId = String(evidence.messageId || '');
  const message = messages.get(messageId);
  if (!message) {
    pushError(errors, 'P0-EVIDENCE', `evidence source ${messageId} does not exist`, {
      claimId,
      messageId,
    });
    return errors;
  }
  if (evidence.offsetUnit !== 'unicode_code_point') {
    pushError(errors, 'P0-EVIDENCE', 'evidence offsetUnit must be unicode_code_point', {
      claimId,
      messageId,
    });
  }
  const start = Number(evidence.start);
  const end = Number(evidence.end);
  const length = codePoints(message.text).length;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > length) {
    pushError(errors, 'P0-EVIDENCE', 'evidence range is invalid', {
      claimId,
      messageId,
      start: evidence.start,
      end: evidence.end,
      sourceLength: length,
    });
    return errors;
  }
  const actualQuote = sliceCodePoints(message.text, start, end);
  if (actualQuote !== evidence.quote) {
    pushError(errors, 'P0-EVIDENCE', 'evidence quote is not the exact source span', {
      claimId,
      messageId,
      expectedQuote: actualQuote,
      actualQuote: evidence.quote,
    });
  }
  if (evidence.textSha256 !== message.textSha256) {
    pushError(errors, 'P0-EVIDENCE', 'evidence raw hash does not match source', {
      claimId,
      messageId,
    });
  }
  return errors;
}

module.exports = {
  sha256Text,
  codePoints,
  sliceCodePoints,
  entityIds,
  rawMessageMap,
  pushError,
  validateRawMessages,
  validateEvidenceSpan,
};

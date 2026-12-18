// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { createHash } = require('node:crypto');

function createOutboundIdentity({ updateStorage, inbox }) {
  function relatedUpdateIds(options = {}) {
    if (options.trackDelivery === false) return [];
    const stored = updateStorage.getStore();
    const contextUpdateId = stored?.updateId;
    return Array.isArray(options.relatedUpdateIds) && options.relatedUpdateIds.length
      ? options.relatedUpdateIds.map(Number).filter(Number.isFinite)
      : (stored?.relatedUpdateIds?.length ? stored.relatedUpdateIds.map(Number)
        : (contextUpdateId === undefined ? [] : [contextUpdateId]));
  }

  function makeDeliveryKey(method, chatId, replyToMessageId, text, suffix, explicit = null) {
    const base = explicit || createHash('sha256')
      .update(`${method}\0${chatId}\0${replyToMessageId || ''}\0${text}`)
      .digest('hex')
      .slice(0, 24);
    return suffix ? `${base}:${suffix}` : base;
  }

  function recordOutboundAck(chatId, method, response, ids, deliveryKey) {
    try {
      inbox.markOutboundAck(ids, deliveryKey, {
        chatId: String(chatId),
        method,
        telegramMessageId: response?.result?.message_id ?? null,
      });
    } catch (error) {
      throw require('./telegram-delivery-policy').annotateUnknownDelivery(error, { method, deliveryKey });
    }
  }
  return { relatedUpdateIds, makeDeliveryKey, recordOutboundAck };
}

module.exports = { createOutboundIdentity };

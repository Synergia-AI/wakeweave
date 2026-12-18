// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { hasTelegramHttpResponse, isConnectPhaseFailure } = require('../../../core/durable/connect-phase-failure');

const DEFAULT_UNKNOWN_RETRY_AFTER_MS = 5 * 60 * 1000;

// A transport error can happen after Telegram accepted the request but before
// the client received the response. Treat that outcome as unknown rather than
// as proof that nothing was delivered.
function isAmbiguousTelegramDeliveryError(error) {
  if (error?.deliveryOutcome === 'unknown') return true;
  if (hasTelegramHttpResponse(error)) return false;
  if (isConnectPhaseFailure(error)) return false;
  const name = String(error?.name || '');
  const code = String(error?.code || error?.cause?.code || '');
  const message = String(error?.message || error || '');
  return /AbortError|TimeoutError/i.test(name)
    || /ECONNRESET|EPIPE|ETIMEDOUT|UND_ERR_(?:CONNECT_)?TIMEOUT|UND_ERR_SOCKET/i.test(code)
    || /fetch failed|timeout|timed out|aborted|socket|connection reset|broken pipe/i.test(message);
}

function annotateUnknownDelivery(error, {
  method,
  deliveryKey,
  attemptNumber = null,
  retryAfterMs = DEFAULT_UNKNOWN_RETRY_AFTER_MS,
} = {}) {
  // Error objects can cross vm/worker boundaries where instanceof Error is
  // false. Preserve the original object and its status/cause metadata.
  const target = error && typeof error === 'object'
    ? error
    : new Error(String(error || 'Telegram delivery failed'));
  target.deliveryOutcome = 'unknown';
  target.deliveryUnknown = true;
  target.telegramMethod = String(method || 'unknown');
  target.deliveryKey = deliveryKey == null ? null : String(deliveryKey);
  target.deliveryAttemptNumber = Number.isFinite(Number(attemptNumber))
    ? Number(attemptNumber)
    : null;
  target.retryAfterMs = Math.max(30_000, Number(retryAfterMs) || DEFAULT_UNKNOWN_RETRY_AFTER_MS);
  return target;
}

async function sendTelegramMutationOnce(sendOnce, method, params, metadata = {}) {
  try {
    return await sendOnce(method, params);
  } catch (error) {
    if (!isAmbiguousTelegramDeliveryError(error)) throw error;
    throw annotateUnknownDelivery(error, { method, ...metadata });
  }
}

function isFrozenReply(deliveryKey) {
  return /^(?:update-\d+:(?:chunk-\d+|error|capacity)|group-reply-[a-f0-9]{24}:\d+)(?::part-\d+)?$/.test(deliveryKey);
}

function createTrackedTelegramMutationSender({
  sendOnce,
  inbox,
  updateIds = [],
  deliveryKey,
  chatId,
  retryAfterMs = DEFAULT_UNKNOWN_RETRY_AFTER_MS,
  publicationTracker = null,
} = {}) {
  if (typeof sendOnce !== 'function') throw new Error('Telegram mutation sender 缺少 sendOnce');
  const ids = [...new Set(updateIds.map(Number).filter(Number.isFinite))];
  if (ids.length && typeof inbox?.markOutboundAttempt !== 'function') {
    throw new Error('Telegram mutation sender 缺少 durable outbound-attempt 账本');
  }
  return async (method, params) => {
    const token = publicationTracker?.before(method, params);
    if (token?.cached) return token.result;
    // Fail closed: when this delivery belongs to a durable update, the attempt
    // must reach disk before the externally visible request starts.
    const frozen = !publicationTracker && ids.length && isFrozenReply(deliveryKey);
    // 人工重排正文不授权重发已送出或结果不明的提示。
    const notice = /^update-\d+:(?:error|capacity)(?::part-\d+)?$/.test(deliveryKey);
    const authorization = frozen && !notice && inbox.getState?.(ids[0])?.retryAuthorization;
    if (frozen && ids.some(id => {
      const prior = inbox.latestOutboundAttempt?.(id, deliveryKey);
      if (prior?.outcome === 'not-sent' && prior.retryAt > Date.now()) {
        throw Object.assign(new Error('提示仍在限流等待期'), {
          status: 429, notSent: true, retryAfter: Math.ceil((prior.retryAt - Date.now()) / 1000),
        });
      }
      return prior && prior.outcome !== 'not-sent' && (!authorization || authorization === prior.authorization);
    })) throw annotateUnknownDelivery(new Error('原回复分片已有未决尝试'), { method, deliveryKey });
    const attempt = ids.length
      ? inbox.markOutboundAttempt(ids, deliveryKey, { chatId: String(chatId), method,
        ...(authorization ? { authorization } : {}) })
      : null;
    // Keep the original sender/retry classification; publication only adds durable identity.
    let result;
    try {
      result = await sendTelegramMutationOnce(sendOnce, method, params, {
        deliveryKey, attemptNumber: attempt?.attemptNumber, retryAfterMs,
      });
    } catch (error) {
      if (frozen && attempt && (error.notSent || isConnectPhaseFailure(error))) {
        const wait = notice && Number.isFinite(error.retryAfter) && error.retryAfter > 0 ? error.retryAfter * 1000 : 0;
        inbox.append({ ...attempt, outcome: 'not-sent', ...(wait && { retryAt: Date.now() + wait }) });
      }
      if (publicationTracker) publicationTracker.failure(token, error);
      throw error;
    }
    // A failed receipt fsync after remote ACK must stay unknown, not be reclassified as a failed send.
    if (publicationTracker && result?.skipped) {
      publicationTracker.failure(token, { cancelledBeforeRequest: true });
      return result;
    }
    if (publicationTracker) publicationTracker.ack(token, result);
    return result;
  };
}

module.exports = {
  DEFAULT_UNKNOWN_RETRY_AFTER_MS,
  annotateUnknownDelivery,
  createTrackedTelegramMutationSender,
  isAmbiguousTelegramDeliveryError,
  isFrozenReply,
  isConnectPhaseFailure,
  sendTelegramMutationOnce,
};

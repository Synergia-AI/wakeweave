// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const DEFAULT_PROVIDER_RETRY_AFTER_MS = 5 * 60 * 1000;

const { providerCapacityCategory } = require('../contracts/provider-capacity.cjs');

function classifyDurableError(error) {
  if (error?.deliveryOutcome === 'unknown' || error?.deliveryUnknown) {
    if (error?.holdDeliveryUnknown === true) {
      return { action: 'delivery-held', category: 'telegram_delivery_unknown_held' };
    }
    if (error.manualRetryOnly) return { action: 'operator-pause', category: 'manual_retry_only' };
    return {
      action: 'delivery-unknown',
      category: 'telegram_delivery_unknown',
      retryAfterMs: Number(error?.retryAfterMs) || DEFAULT_PROVIDER_RETRY_AFTER_MS,
    };
  }
  if (['TETHER_INFERENCE_AMBIGUOUS', 'TETHER_DELIVERY_AMBIGUOUS'].includes(error?.code)) {
    return { action: 'operator-pause', category: 'causal_ambiguity' };
  }
  if (error?.code === 'ENGINE_RECOVERY_PENDING' && error?.requestId && error?.requestContext) {
    return { action: 'pause', category: 'engine_result_recovery', retryAfterMs: 30_000 };
  }
  if (error?.manualRetryOnly && error.code === 'SAFETY_TEMPLATE_EXHAUSTED') {
    return { action: 'operator-pause', category: 'safety_refusal' };
  }
  if (error?.manualRetryOnly && error.code === 'RESPONSE_CONTRACT_INVALID') {
    return { action: 'operator-pause', category: 'response_format' };
  }
  if (error?.manualRetryOnly) return { action: 'operator-pause', category: 'manual_retry_only' };
  if (error?.circuitOpen || error?.pauseRetry) {
    return {
      action: 'pause',
      category: error?.circuitOpen ? 'circuit_open' : 'explicit_pause',
      retryAfterMs: error?.retryAfterMs,
    };
  }
  if (Number(error?.retryAfter) > 0 || Number(error?.status) === 429) {
    return {
      action: 'pause',
      category: 'telegram_rate_limit',
      retryAfterMs: Math.max(1000, Number(error?.retryAfter) * 1000 || DEFAULT_PROVIDER_RETRY_AFTER_MS),
    };
  }
  const providerCategory = providerCapacityCategory(error);
  if (providerCategory) {
    return {
      action: 'pause',
      category: providerCategory,
      retryAfterMs: Number(error?.retryAfterMs) || DEFAULT_PROVIDER_RETRY_AFTER_MS,
    };
  }
  return { action: 'fail', category: 'ordinary_failure' };
}

function applyDurableFailure(inbox, updateId, error) {
  const policy = classifyDurableError(error);
  if (policy.action === 'delivery-held') return inbox.markDeliveryHeld(updateId, error);
  if (policy.action === 'operator-pause') return inbox.markOperatorPaused(updateId, error);
  if (policy.action === 'delivery-unknown') {
    return inbox.markDeliveryUnknown(updateId, error, policy.retryAfterMs);
  }
  if (policy.action === 'pause') return inbox.markPaused(updateId, error, policy.retryAfterMs);
  return inbox.markFailed(updateId, error);
}

module.exports = {
  DEFAULT_PROVIDER_RETRY_AFTER_MS,
  applyDurableFailure,
  classifyDurableError,
  providerCapacityCategory,
};

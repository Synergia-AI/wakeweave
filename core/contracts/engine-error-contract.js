// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('./diagnostic-error.cjs');

const FLAGS = ['circuitOpen', 'pauseRetry', 'manualRetryOnly', 'toolSideEffects', 'providerFailure'];
const RETRY_FIELDS = ['retryAfter', 'retryAfterMs'];

function serializeEngineError(error) {
  const result = { error: diagnosticError(error), code: error?.code ? String(error.code) : null };
  const { providerCapacityCategory } = require('./provider-capacity.cjs');
  const category = providerCapacityCategory(error);
  if (category) result.capacityCategory = category;
  for (const flag of FLAGS) result[flag] = Boolean(error?.[flag]);
  if (Number.isInteger(error?.status) && error.status >= 100 && error.status <= 599) result.status = error.status;
  for (const field of RETRY_FIELDS) {
    if (Number.isFinite(error?.[field]) && error[field] >= 0) result[field] = error[field];
  }
  return result;
}

function deserializeEngineError(message) {
  const error = new Error(message.error || 'daemon 返回失败但没给错误信息');
  const fields = serializeEngineError({ ...message, message: error.message });
  delete fields.error;
  for (const [key, value] of Object.entries(fields)) {
    if (value !== null && value !== false) error[key] = value;
  }
  return error;
}

module.exports = { serializeEngineError, deserializeEngineError };

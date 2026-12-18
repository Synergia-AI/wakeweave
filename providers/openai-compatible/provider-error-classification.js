// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');
const { providerFailureDetails } = require('./provider-http-diagnostics.js');

// Node 的 fetch 会把真正的死因（ECONNRESET / socket hang up /
// TLS / DNS）包进 error.cause，只打 error.message 就永远只看得到「fetch
// failed」这五个字。AggregateError 也可能把真正的故障藏在内部。
// 折叠链的日志展开到根因，便于区分 DNS、TLS 和连接错误。
function describeProviderError(error) {
  return diagnosticError(error);
}

// 超时和「抖动」要分开：抖动值得同档重试，超时不值得——它意味着这一档此刻
// 就是慢的，再等一个满额超时只是把总时长翻倍。undici 的超时有两种形状：
// AbortSignal 触发的 TimeoutError（code 23）和 undici 自己的 headers/body timeout。
function isTimeoutProviderError(error) {
  let node = error;
  let depth = 0;
  while (node && depth < 6) {
    depth += 1;
    const name = String(node.name || '');
    const code = String(node.code || '');
    const message = String(providerFailureDetails(node).message || '');
    if (name === 'TimeoutError' || name === 'HeadersTimeoutError' || name === 'BodyTimeoutError') return true;
    if (code === '23' || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT') return true;
    if (/aborted due to timeout|Headers Timeout|Body Timeout/i.test(message)) return true;
    node = node.cause;
  }
  return false;
}

function isRetryableProviderError(error) {
  const message = String(providerFailureDetails(error).message || '');
  if (PERMANENT_PROVIDER_ERROR_PATTERN.test(message)) return false;
  return isProviderTimeoutError(error)
    || error?.status === 429
    || Number(error?.status) >= 500
    || /fetch failed|timeout|aborted|ECONNRESET|EPIPE|ETIMEDOUT/i.test(message);
}

function isProviderTimeoutError(error) {
  return error?.name === 'TimeoutError'
    || /timeout|timed out|aborted/i.test(String(providerFailureDetails(error).message || ''));
}

const PERMANENT_PROVIDER_ERROR_PATTERN =
  /invalid[_ ]?(api[_ ]?key|token)|unauthor|forbidden|insufficient|quota|balance|inappropriate|prohibited|safety|content[_ ]filter|not[_ ]found|unpurchased|access ?denied|(?:daily|weekly|monthly)\s+(?:token\s+)?limit|exceeded.*(?:daily|weekly|monthly).*limit/i;

module.exports = { describeProviderError, isTimeoutProviderError, isRetryableProviderError, isProviderTimeoutError };

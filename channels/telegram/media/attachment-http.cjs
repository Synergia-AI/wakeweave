// SPDX-License-Identifier: AGPL-3.0-only AND MIT
'use strict';

// Portions derived from Codex-tg-Bridge/src/telegram-image-utils.mjs (MIT).
// Copyright (c) 2026 Codex-tg-Bridge contributors. See THIRD_PARTY_NOTICES.md.

const { normalizeTelegramApiBase } = require('../transport/telegram-api-base.cjs');

// 接口地址由 bridge.js 启动时按 .env 的 TELEGRAM_API_BASE 设一次，没设就是官方。
let telegramApiBase = normalizeTelegramApiBase('');
function setTelegramApiBase(value) {
  telegramApiBase = normalizeTelegramApiBase(value);
  return telegramApiBase;
}
const DEFAULT_FETCH_ATTEMPTS = 4;
const DEFAULT_RETRY_BASE_MS = 500;

function sleep(ms) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

function describeFetchError(error) {
  if (require('./attachment-budget.cjs').isBudgetFailure(error)) return error.message;
  if (error?.code === 'ATTACHMENT_CACHE_BUDGET') return '附件缓存预算不足，仅此附件未接收，消息继续处理。';
  return diagnosticError(error);
}

function isRetryableFetchError(error) {
  if (error?.networkRetry === true) return true;
  const status = Number(error?.status || 0);
  if (Number(error?.retryAfter || 0) > 0) return true;
  if (status === 408 || status === 429 || status >= 500) return true;
  const diagnostic = [error?.name, error?.message, error?.cause?.code].join(' ');
  return /fetch failed|timeout|aborted|ECONNRESET|ECONNREFUSED|ENETUNREACH|EAI_AGAIN|ETIMEDOUT|EPIPE|UND_ERR_/i
    .test(diagnostic);
}

function telegramHttpError(response, data, fallbackMessage) {
  const error = new Error(
    data?.description
      || (data == null ? fallbackMessage : '')
      || response.statusText
      || fallbackMessage,
  );
  error.status = response.status;
  error.retryAfter = Number(
    data?.parameters?.retry_after
      || response.headers.get('retry-after')
      || 0,
  );
  if (response.ok && data == null) error.retryable = true;
  return error;
}

async function withBoundedFetchRetry(operation, {
  stage,
  timeoutMs,
  attemptTimeoutMs,
  maxAttempts = DEFAULT_FETCH_ATTEMPTS,
  retryBaseMs = DEFAULT_RETRY_BASE_MS,
  log = () => {},
} = {}) {
  const attempts = Math.max(1, Math.min(8, Number(maxAttempts) || DEFAULT_FETCH_ATTEMPTS));
  const budgetMs = Math.max(1, Number(timeoutMs) || 40000);
  // 每次尝试单独限时（不超过剩余预算），连接挂住时也能轮到下一次；缺省仍是整笔预算。
  const perAttemptMs = Math.max(1, Number(attemptTimeoutMs) || budgetMs);
  const startedAt = Date.now();
  let lastError;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const remainingMs = budgetMs - (Date.now() - startedAt);
    if (remainingMs <= 0) break;

    try {
      return await operation({ signal: AbortSignal.timeout(Math.min(perAttemptMs, remainingMs)) });
    } catch (error) {
      lastError = Object.assign(new Error(describeFetchError(error)), {
        ...(error?.code ? { code: error.code } : {}),
        telegramStage: stage, networkRetry: isRetryableFetchError(error),
        status: Number.isInteger(error?.status) ? error.status : undefined,
        retryAfter: Number(error?.retryAfter) || 0,
      });
      const retryable = error.retryable === true || isRetryableFetchError(error);
      if (!retryable || attempt === attempts) throw lastError;

      const retryAfterMs = Number(error.retryAfter || 0) > 0
        ? Math.min(Number(error.retryAfter) * 1000, 60000)
        : Math.min(Math.max(0, Number(retryBaseMs) || 0) * (2 ** (attempt - 1)), 5000);
      if ((Date.now() - startedAt) + retryAfterMs >= budgetMs) throw lastError;

      log(
        `[telegram-media] ${stage} 第 ${attempt}/${attempts} 次失败，`
        + `${retryAfterMs}ms 后重试：${describeFetchError(error)}`,
      );
      await sleep(retryAfterMs);
    }
  }

  throw lastError || new Error(`${stage || 'Telegram fetch'} timed out`);
}

async function fetchTelegramJson(url, params, {
  fetchImpl = globalThis.fetch,
  maxAttempts = DEFAULT_FETCH_ATTEMPTS,
  retryBaseMs = DEFAULT_RETRY_BASE_MS,
  timeoutMs = 40000,
  attemptTimeoutMs,
  log = () => {},
  stage = 'getFile',
} = {}) {
  return withBoundedFetchRetry(async ({ signal }) => {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal,
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.ok) {
      throw telegramHttpError(response, data, 'invalid Telegram JSON response');
    }
    return data.result;
  }, { stage, timeoutMs, attemptTimeoutMs, maxAttempts, retryBaseMs, log });
}

// getFile 持续挂起时，切换出口也未必能恢复。同一聊天后续消息会被每张图的多次超时拖住。
// 跟着排队。连续两次 getFile 因超时/断连失败后，接下来 3 分钟每次只试一次、最多等 5 秒；
// 到期后下一次照常试，取到一次就恢复原样。图照样每张都去取，没有跳过任何一张。
const GETFILE_TRIP_AFTER = 2;
const GETFILE_COOLDOWN_MS = 3 * 60 * 1000;
const GETFILE_QUICK_ATTEMPT_MS = 5000;
const getFileHealth = { consecutiveFailures: 0, quickUntil: 0 };

function resetGetFileHealthForTest() {
  getFileHealth.consecutiveFailures = 0;
  getFileHealth.quickUntil = 0;
}

async function fetchTelegramGetFile(api, fileId, options = {}) {
  const { log = () => {}, now = Date.now } = options;
  const quick = now() < getFileHealth.quickUntil;
  try {
    const result = await fetchTelegramJson(`${api}/getFile`, { file_id: fileId }, quick
      ? { ...options, maxAttempts: 1, timeoutMs: GETFILE_QUICK_ATTEMPT_MS, attemptTimeoutMs: GETFILE_QUICK_ATTEMPT_MS }
      : options);
    if (getFileHealth.consecutiveFailures || getFileHealth.quickUntil) {
      log('[telegram-media] getFile 又能取到了，恢复正常等待');
    }
    getFileHealth.consecutiveFailures = 0;
    getFileHealth.quickUntil = 0;
    return result;
  } catch (error) {
    if (!isRetryableFetchError(error)) throw error;
    getFileHealth.consecutiveFailures += 1;
    if (getFileHealth.consecutiveFailures >= GETFILE_TRIP_AFTER) {
      if (!quick) {
        log(`[telegram-media] getFile 连续 ${getFileHealth.consecutiveFailures} 次没回，接下来 3 分钟每次只等 5 秒`);
      }
      getFileHealth.quickUntil = now() + GETFILE_COOLDOWN_MS;
    }
    if (!quick) throw error;
    // 超时错误是 DOMException，message 只读，另包一层；不挂 cause（它的 code 是数字，会被拼进说明）。
    const wrapped = new Error(`Telegram 取文件接口这几分钟一直没回，这次只等了 5 秒：${describeFetchError(error)}`);
    wrapped.telegramStage = error.telegramStage;
    throw wrapped;
  }
}

async function fetchTelegramFile(url, {
  fetchImpl = globalThis.fetch,
  maxAttempts = DEFAULT_FETCH_ATTEMPTS,
  retryBaseMs = DEFAULT_RETRY_BASE_MS,
  timeoutMs,
  attemptTimeoutMs,
  maxBytes = 0,
  log = () => {},
  stage = 'file-download',
} = {}) {
  const limit = Number(maxBytes) > 0 ? Number(maxBytes) : 0;
  return withBoundedFetchRetry(async ({ signal }) => {
    const response = await fetchImpl(url, { signal });
    if (!response.ok) {
      throw telegramHttpError(
        response,
        null,
        `download failed: ${response.status} ${response.statusText}`,
      );
    }
    const contentLength = Number(response.headers?.get?.('content-length') || 0);
    if (limit > 0 && Number.isFinite(contentLength) && contentLength > limit) {
      try { await response.body?.cancel?.(); } catch (_) {}
      throw Object.assign(new Error(`attachment exceeds ${limit} bytes`), { code: 'ATTACHMENT_TOO_LARGE', retryable: false });
    }
    let buffer;
    if (limit > 0 && response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = Buffer.from(value);
          total += chunk.length;
          if (total > limit) {
            await reader.cancel().catch(() => {});
            throw Object.assign(new Error(`attachment exceeds ${limit} bytes`), { code: 'ATTACHMENT_TOO_LARGE', retryable: false });
          }
          chunks.push(chunk);
        }
      } finally {
        try { reader.releaseLock?.(); } catch (_) {}
      }
      buffer = Buffer.concat(chunks, total);
    } else {
      buffer = Buffer.from(await response.arrayBuffer());
      if (limit > 0 && buffer.length > limit) {
        throw Object.assign(new Error(`attachment exceeds ${limit} bytes`), { code: 'ATTACHMENT_TOO_LARGE', retryable: false });
      }
    }
    return {
      buffer,
      mimeType: response.headers.get('content-type')?.split(';')[0] || '',
    };
  }, { stage, timeoutMs, attemptTimeoutMs, maxAttempts, retryBaseMs, log });
}

function getTelegramApiBase() { return telegramApiBase; }

module.exports = { describeFetchError, setTelegramApiBase, withBoundedFetchRetry, fetchTelegramGetFile, fetchTelegramFile, resetGetFileHealthForTest, DEFAULT_FETCH_ATTEMPTS, DEFAULT_RETRY_BASE_MS, getTelegramApiBase };

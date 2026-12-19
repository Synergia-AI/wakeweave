// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { requireDeploySection } = require('../../core/contracts/deploy-profile.js');
const { providerResponseError } = require('../openai-compatible/provider-http-diagnostics.js');
const { requestSignal } = require('../../core/transport/worker-stop.js');
const { currentModelOutbound } = require('../../core/transport/model-outbound.js');
const DEFAULT_ENDPOINT = requireDeploySection('endpoints').eventCard;
const DEFAULT_MODEL = 'deepseek/deepseek-v4.1-flash';
const DEFAULT_STATION = 'event-card';

// 拼事件计划时有好几处按字数截断（memory-card-manager.js 里 slice(0, 900)、slice(0, 100) 等），
// 会把表情从中间切开，留下半个代理字符；首档收到就 400「unexpected end of hex escape」，白白掉到下一档。
// 发出去之前把落单的半个字符去掉（成对的正常表情不动），去掉几个记一行。
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
function dropLoneSurrogates(messages, log, traceId) {
  let dropped = 0;
  const cleaned = (Array.isArray(messages) ? messages : []).map((message) => {
    if (typeof message?.content !== 'string') return message;
    const content = message.content.replace(LONE_SURROGATE, () => { dropped += 1; return ''; });
    return content === message.content ? message : { ...message, content };
  });
  if (dropped) log(`[event-provider] ${traceId} 去掉 ${dropped} 个被截断的半截表情`);
  return cleaned;
}

function createSingleEventProviderCall({
  apiKey,
  endpoint = DEFAULT_ENDPOINT,
  model = DEFAULT_MODEL,
  station = DEFAULT_STATION,
  extraHeaders = {},
  extraBody = {},
  timeoutMs = 10 * 60 * 1000,
  fetchImpl = null,
  log = console.log,
} = {}) {
  const { describeCardRequestShape } = require('./card-provider-trace.js');
  const { describeProviderError } = require('../openai-compatible/provider-error-classification.js');
  const { backgroundFetchInit } = require('./provider-background-transport.js');
  const { assertFoldNotSafetyBlocked } = require('../../memory/fold/fold-output-contract.js');
  let seq = 0;
  return async function generateEventCard(messages, meta, { signal } = {}) {
    signal?.throwIfAborted();
    const traceId = `event-${seq += 1}`;
    log(`[event-provider] ${traceId} ${station} ${describeCardRequestShape(messages, meta)} start`);
    const outbound = currentModelOutbound();
    const doFetch = fetchImpl || ((url, init) => outbound.request(url, init));
    let res;
    let data;
    try {
      res = await doFetch(endpoint, backgroundFetchInit({
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', ...extraHeaders },
        body: JSON.stringify({ model, messages: dropLoneSurrogates(messages, log, traceId), ...extraBody }),
        signal: requestSignal(timeoutMs, signal),
      }, timeoutMs));
      const raw = await outbound.readText(res);
      signal?.throwIfAborted();
      try { data = JSON.parse(raw); } catch (_) { data = null; }
    } catch (error) {
      signal?.throwIfAborted();
      log(`[event-provider] ${traceId} failed：${describeProviderError(error)}`);
      throw error;
    }
    if (!res.ok || !data || data.error) {
      const error = providerResponseError({ station, status: res.status, requestId: traceId,
        message: data?.error?.message || `HTTP ${res.status}`, providerCode: data?.error?.code || data?.error?.type || '' });
      const retryAfterHeader = typeof res.headers?.get === 'function' ? res.headers.get('retry-after') : null;
      if (retryAfterHeader) {
        const retryAfterSec = Number(retryAfterHeader);
        if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
          error.retryAfterMs = retryAfterSec * 1000;
        } else {
          const parsedDate = Date.parse(retryAfterHeader);
          if (Number.isFinite(parsedDate) && parsedDate > Date.now()) error.retryAfterMs = parsedDate - Date.now();
        }
      }
      log(`[event-provider] ${traceId} failed status=${res.status} ${diagnosticError(error)}`);
      throw error;
    }
    // 被上游审核顶替的正文（finish_reason=content_filter 等）不收：亲密内容不能被净化后入库。
    assertFoldNotSafetyBlocked(data, station);
    if (typeof data.choices?.[0]?.message?.content !== 'string' || !data.choices[0].message.content.trim()) {
      throw Object.assign(new Error('事件卡档没有可用正文，换下一档'), { code: 'EVENT_CARD_EMPTY' });
    }
    data._providerMeta = { purpose: 'event-card', provider: station, station, model };
    log(`[event-provider] ${traceId} ok station=${station} in=${data.usage?.prompt_tokens ?? '?'} out=${data.usage?.completion_tokens ?? '?'}`);
    return data;
  };
}

// 事件卡接上后备档位。
// 第一档没额度（余额不足 / 402）就关 12 小时、直接换下一档，不在同档重试；其他失败也换下一档。
const EVENT_QUOTA_SKIP_MS = 12 * 60 * 60 * 1000;
const EVENT_RATE_LIMIT_DEFAULT_SKIP_MS = 10 * 60 * 1000;
const EVENT_RATE_LIMIT_MAX_SKIP_MS = 60 * 60 * 1000;
const EVENT_BAD_REQUEST_SKIP_MS = 10 * 60 * 1000;
function createEventProviderCall({ apiKey, fallbacks = [], now = Date.now, log = console.log, ...primary } = {}) {
  if (!apiKey) throw new Error('事件 worker 的后台链没有可用档（看 config.foldModelChain 和 .env.openrouter）');
  const { isQuotaExhausted } = require('./helper-quota-store.js');
  const tiers = [{ apiKey, ...primary }, ...fallbacks.filter((tier) => tier?.apiKey)]
    .map((tier) => ({ station: tier.station || DEFAULT_STATION, call: createSingleEventProviderCall({ ...tier, log }) }));
  const skipUntil = new Map();
  return async function generateEventCard(messages, meta, controls) {
    const signal = controls?.signal;
    signal?.throwIfAborted();
    let lastError = null;
    for (const tier of tiers) {
      if (Number(skipUntil.get(tier.station) || 0) > now()) continue;
      try {
        return await tier.call(messages, meta, controls);
      } catch (error) {
        signal?.throwIfAborted();
        lastError = error;
        const status = Number(error?.status || error?.httpStatus || 0);
        if (isQuotaExhausted(error)) {
          skipUntil.set(tier.station, now() + EVENT_QUOTA_SKIP_MS);
          log(`[event-provider] ${tier.station} 没额度，关 12 小时，换下一档`);
        } else if (status === 429) {
          const waitMs = Math.min(EVENT_RATE_LIMIT_MAX_SKIP_MS, Math.max(60_000, Number(error?.retryAfterMs) || EVENT_RATE_LIMIT_DEFAULT_SKIP_MS));
          skipUntil.set(tier.station, now() + waitMs);
          log(`[event-provider] ${tier.station} 限流(429)，冷却 ${Math.round(waitMs / 1000)} 秒，换下一档`);
        } else if (status === 400) {
          skipUntil.set(tier.station, now() + EVENT_BAD_REQUEST_SKIP_MS);
          log(`[event-provider] ${tier.station} 拒收请求(400)，冷却 ${Math.round(EVENT_BAD_REQUEST_SKIP_MS / 1000)} 秒，换下一档`);
        } else if (tiers.length > 1) {
          log(`[event-provider] ${tier.station} 失败，换下一档：${diagnosticError(error)}`);
        }
      }
    }
    throw lastError || new Error('事件卡所有档都在冷却中');
  };
}

module.exports = { createEventProviderCall, dropLoneSurrogates };

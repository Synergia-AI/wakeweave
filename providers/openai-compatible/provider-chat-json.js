// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { fetchWithToolSignatureRetry } = require('./tool-signature-protocol.js');
const { readProviderJson } = require('./provider-response-reader.js');
const { providerErrorText, dumpRejectedRequest, providerResponseError, providerOutcomeCode } = require('./provider-http-diagnostics.js');
const { markProviderFetchOutcome } = require('../../core/turn/heartbeat-usage-context');
const { isRetryableProviderError, isProviderTimeoutError } = require('./provider-error-classification.js');
const { hedgeAbortedError, heartbeatAbort, providerSignal, providerRetrySleep } = require('./provider-request-timing.js');

async function requestJsonCandidate({ provider, model, messages, tools, routing, requestTimeoutMs, routeTag }) {
  const body = JSON.stringify({
    model,
    messages,
    tools,
    tool_choice: routing.forceTextOnly ? 'none' : undefined,
    response_format: routing.groupJsonObject ? { type: 'json_object' } : undefined,
    parallel_tool_calls: tools ? false : undefined,
    max_tokens: Number(routing.maxOutputTokens) || 8000,
  });
  const headers = { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json', ...provider.extraHeaders };
  const res = await fetchWithToolSignatureRetry(provider.url, {
    method: 'POST',
    headers,
    body,
    signal: providerSignal(AbortSignal.timeout(requestTimeoutMs), routing),
  });
  // 「200 但回 SSE」的站以前被当失败；与折叠路径共用 readProviderJson，失败仍按 null 走原状态码判断。
  const data = await readProviderJson(res, provider.stationKey || provider.name).catch(error => {
    if (error?.code === 'HEARTBEAT_YIELD') throw error;
    if (error?.code === 'MODEL_RESPONSE_TOO_LARGE') {
      markProviderFetchOutcome(res, { outcome: 'response_parse_error', errorCode: error.code });
      if (!res.ok) {
        const failure = providerResponseError({ station: provider.stationKey || provider.name,
          status: res.status, message: error.message, cause: error });
        failure.code = error.code;
        throw failure;
      }
      throw error;
    }
    return null;
  });
  if (!res.ok || data?.error || !data) {
    const upstreamCode = data?.error?.code || data?.error?.type;
    markProviderFetchOutcome(res, {
      outcome: !data ? 'response_parse_error' : 'provider_error',
      errorCode: providerOutcomeCode(res.status, upstreamCode),
      usagePresent: Boolean(data?.usage),
    });
    dumpRejectedRequest(`${routeTag}-${provider.name}`, res.status, body, data, headers);
    const error = providerResponseError({ station: provider.stationKey || provider.name, status: res.status,
      message: providerErrorText(res.status, data), providerCode: routing.helperQuota ? upstreamCode || '' : undefined });
    error.retryAfter = Number(data?.error?.metadata?.retry_after || data?.retry_after) || 0;
    throw error;
  }
  return { data, res };
}

function acceptJsonCandidate(res, data, provider, model) {
  data._providerMeta = {
    purpose: 'chat',
    provider: provider.name,
    station: provider.stationKey || provider.name,
    stationLabel: provider.stationLabel || provider.stationKey || provider.name,
    model,
  };
  markProviderFetchOutcome(res, {
    outcome: 'accepted',
    finishReason: data?.choices?.[0]?.finish_reason ?? null,
    usagePresent: Boolean(data?.usage),
  });
  return data;
}

// 跨站单发：只打指定的站，不走主链 failover。失败照常抛 providerFailure，
// 群聊那层已有的"分路失败→回退主链+冷却 5 分钟"逻辑会接住。
async function callCrossStationChat({ provider, model }, messages, tools, routing, port) {
  let lastError;
  const requestTimeoutMs = Math.max(
    1,
    Number(routing.requestTimeoutMs) || port.timeoutMs,
  );
  for (let attempt = 1; attempt <= port.maxAttempts; attempt++) try {
    if (routing.helperQuota) port.assertQuota({ provider, model });
    const { data, res } = await requestJsonCandidate({ provider, model, messages, tools, routing, requestTimeoutMs, routeTag: 'cross' });
    return acceptJsonCandidate(res, data, provider, model);
  } catch (error) {
    if (error?.code === 'HEARTBEAT_YIELD') throw error;
    if (routing.helperQuota && (error?.code === 'HELPER_QUOTA_WAIT'
      || port.recordQuota({ provider, model }, error))) throw error;
    heartbeatAbort(routing);
    lastError = error;
    // 超时一律不在同站重试（与流式路径、折叠链一致）。
    // 503（站里 worker 满了、暂不可用）也不在同站再试。 起同站再试 14 次全又是 503，群批白等 3–7 秒；
    // 跨站单发的上一层（群聊链、心跳的群聊链）会换下一档。
    const stationUnavailable = Number(error?.status) === 503;
    const retry = !isProviderTimeoutError(error)
      && !stationUnavailable
      && isRetryableProviderError(error)
      && attempt < port.maxAttempts;
    port.log(`[provider] 跨站 ${provider.name} chat 第 ${attempt}/${port.maxAttempts} 次失败${retry ? '，重试' : stationUnavailable ? '，503 不在同站再试' : ''}：${diagnosticError(error)}`);
    if (retry) await providerRetrySleep(error.retryAfter ? Math.min(error.retryAfter * 1000, 30000) : 400 * (2 ** (attempt - 1)), routing);
    else break;
  }
  const error = lastError || new Error(`跨站 ${provider.name} 无可用响应`);
  error.providerFailure = true;
  if (routing.timeoutKind && isProviderTimeoutError(error)) {
    error.timeoutKind = routing.timeoutKind;
  }
  throw error;
}

async function callChatChain(messages, tools, modelOverride, routing, port) {
  let lastError;
  let quotaWait;
  const requestTimeoutMs = Math.max(
    1,
    Number(routing.requestTimeoutMs) || port.timeoutMs,
  );
  const providerIndices = Array.isArray(routing.providerIndices)
    ? routing.providerIndices : port.order(routing);
  providerLoop:
  for (const index of providerIndices) {
    if (routing.abortSignal?.aborted) break;
    const provider = port.providers[index];
    const useOverride = Boolean(modelOverride)
      && (!routing.overrideProviderName || provider.name === routing.overrideProviderName);
    const requestModel = useOverride
      ? modelOverride
      : routing.fallbackModelPurpose === 'fold'
        ? provider.foldModel
        : (modelOverride || provider.model);
    for (let attempt = 1; attempt <= port.maxAttempts; attempt++) try {
      if (routing.helperQuota) port.assertQuota({ provider, model: requestModel });
      const { data, res } = await requestJsonCandidate({ provider, model: requestModel, messages, tools, routing, requestTimeoutMs, routeTag: 'chat' });
      if (routing.validateHedgeCandidate) {
        const m = data.choices?.[0]?.message;
        if (!(typeof m?.content === 'string' && m.content.trim()) && !(Array.isArray(m?.tool_calls) && m.tool_calls.some(c => typeof c?.function?.name === 'string' && c.function.name.trim()))) {
          const error = new Error('并行接力档没有可消费的消息');
          error.code = 'MODEL_NO_USABLE_MESSAGE';
          markProviderFetchOutcome(res, { outcome: 'response_parse_error', errorCode: error.code, usagePresent: Boolean(data.usage) });
          throw error;
        }
      }
      if (!routing.borrowOnce) port.markActive(index);
      return acceptJsonCandidate(res, data, provider, requestModel);
    } catch (error) {
      if (error?.code === 'HEARTBEAT_YIELD') throw error;
      if (routing.helperQuota && (error?.code === 'HELPER_QUOTA_WAIT'
        || port.recordQuota({ provider, model: requestModel }, error))) {
        if (!quotaWait || error.retryAt < quotaWait.retryAt) quotaWait = error;
        break;
      }
      heartbeatAbort(routing);
      // 并行的另一节先回了，这一节是被桥掐掉的：不算这一站坏，也不再往下试。
      if (routing.abortSignal?.aborted) {
        lastError = routing.abortSignal.reason || hedgeAbortedError();
        break providerLoop;
      }
      lastError = error;
      const failFastTimeout = routing.failFastOnTimeout === true
        && isProviderTimeoutError(error);
      // 超时一律不在同站重试。私聊续写/重 roll/纠正/工具收口走的
      // 非流式调用以前超时后同站再等一次 240 秒，三站最坏 24 分钟、付 6 次钱且不记账；
      // 流式路径和折叠链早就是「超时直接换下一站」，这里对齐。
      // 私聊（noSameStationRetry）任何错都不在同一节再试，直接交给下一节——
      // 一个中转站憋 3 分钟回「Upstream service temporarily unavailable」，桥又在它上面等了 4 分半。
      const retry = !routing.noSameStationRetry
        && !isProviderTimeoutError(error)
        && isRetryableProviderError(error)
        && attempt < port.maxAttempts;
      port.log(`[provider] ${provider.name} chat 第 ${attempt}/${port.maxAttempts} 次失败${retry ? '，同 provider 重试' : port.providers.length > 1 ? '，尝试下一个显式候选' : ''}：${diagnosticError(error)}`);
      if (retry) await providerRetrySleep(error.retryAfter ? Math.min(error.retryAfter * 1000, 30000) : 400 * (2 ** (attempt - 1)), routing);
      else if (failFastTimeout && !routing.advanceProviderOnTimeout) break providerLoop;
      else break;
    }
  }
  const error = lastError || quotaWait || new Error('没有可用 provider');
  error.providerFailure = true;
  if (routing.timeoutKind && isProviderTimeoutError(error)) {
    error.timeoutKind = routing.timeoutKind;
  }
  return port.onExhausted(error);
}

module.exports = { callCrossStationChat, callChatChain };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { providerFailureDetails } = require('../openai-compatible/provider-http-diagnostics.js');

const { DEFAULT_BACKGROUND_TIMEOUT_MS } = require('./provider-background-transport.js');
const { describeProviderError, isTimeoutProviderError, isRetryableProviderError } = require('../openai-compatible/provider-error-classification.js');
const { sleep } = require('../openai-compatible/provider-request-timing.js');
const { requestFoldCandidate } = require('./fold-request.js');

async function callConfiguredFoldEndpoint(candidate, messages, maxTokens, usagePurpose, remainingMs, port) {
  port.assertQuota(candidate);
  if (!candidate.provider?.url || !candidate.provider?.apiKey) {
    throw new Error('专用折叠端点未配置凭证');
  }
  if (port.endpointIsCooling()) {
    const error = new Error('专用折叠端点正在熔断冷却');
    error.foldCandidateSkipped = true;
    throw error;
  }
  const foldMaxAttempts = Math.max(1, Number(port.maxAttempts) || 2);
  const tierDeadline = Date.now() + Math.max(1, Number(remainingMs) || port.backgroundTimeoutMs || DEFAULT_BACKGROUND_TIMEOUT_MS);
  const remainingAttemptMs = () => Math.max(0, Math.min(
    port.backgroundTimeoutMs || DEFAULT_BACKGROUND_TIMEOUT_MS, tierDeadline - Date.now(),
  ));
  let lastError;
  for (let attempt = 1; attempt <= foldMaxAttempts; attempt++) {
    const perAttemptMs = remainingAttemptMs();
    if (perAttemptMs <= 0) break;
    try {
      const data = await port.withPermit(
        usagePurpose,
        attempt,
        async () => {
          port.assertQuota(candidate);
          const requestMs = remainingAttemptMs();
          if (requestMs <= 0) throw new Error('折叠档位预算耗尽');
          const parsed = await requestFoldCandidate({
            provider: candidate.provider, model: candidate.model, messages, maxTokens,
            reasoningEffort: port.reasoningEffort, withThinking: true,
            requestTimeoutMs: requestMs, backgroundTimeoutMs: port.backgroundTimeoutMs,
          });
          port.assertUsable(parsed, usagePurpose, 'fold-endpoint', candidate.model, candidate.station);
          return parsed;
        },
        port.inputChars(messages),
        // 等位最多占这一档份额的一半：等不到就跳过，把剩下的时间留给别的档，
        // 而不是先白等 10 分钟再开始跑。
        Math.max(1, Math.floor(perAttemptMs / 2)),
      );
      port.logUsage(data.usage, {
        purpose: usagePurpose,
        provider: 'fold-endpoint',
        model: candidate.model,
      });
      data._providerMeta = { purpose: usagePurpose, provider: 'fold-endpoint', station: 'fold-endpoint', model: candidate.model };
      port.markEndpointHealthy();
      return data;
    } catch (error) {
      if (error?.code === 'HEARTBEAT_YIELD') throw error;
      if (error?.code === 'HELPER_QUOTA_WAIT' || port.recordQuota(candidate,error)) throw error;
      lastError = error;
      // 超时不在同档重试（见 _callConfiguredFoldProvider 里的同一条注释）
      const timedOut = isTimeoutProviderError(error);
      const retryable = !timedOut && (isRetryableProviderError(error)
        || /openai_error/i.test(String(providerFailureDetails(error).message || '')));
      if (retryable && attempt < foldMaxAttempts) {
        port.log(`[provider] 折叠链 ${candidate.station} 第 ${attempt}/${foldMaxAttempts} 次失败，重试：${describeProviderError(error)}`);
        continue;
      }
      if (timedOut) {
        port.log(`[provider] 折叠链 ${candidate.station} 超时不重试直接换档：${describeProviderError(error)}`);
      }
      break;
    }
  }
  port.markEndpointFailed('跳到折叠链下一档');
  throw lastError || new Error('专用折叠端点无可用响应');
}

async function callConfiguredFoldProvider(candidate, messages, maxTokens, usagePurpose, remainingMs, port) {
  let lastError;
  const tierDeadline = Date.now() + Math.max(1, Number(remainingMs) || port.backgroundTimeoutMs || DEFAULT_BACKGROUND_TIMEOUT_MS);
  const remainingAttemptMs = () => Math.max(0, Math.min(
    port.backgroundTimeoutMs || DEFAULT_BACKGROUND_TIMEOUT_MS, tierDeadline - Date.now(),
  ));
  for (let attempt = 1; attempt <= port.maxAttempts; attempt++) {
    const perAttemptMs = remainingAttemptMs();
    if (perAttemptMs <= 0) break;
    try {
      port.assertQuota(candidate);
      const data = await requestFoldCandidate({
        provider: candidate.provider, model: candidate.model, messages, maxTokens,
        reasoningEffort: port.reasoningEffort,
        requestTimeoutMs: perAttemptMs, backgroundTimeoutMs: port.backgroundTimeoutMs,
      });
      port.assertUsable(data, usagePurpose, candidate.station, candidate.model, candidate.station);
      const providerIndex = port.providers.findIndex(
        (provider) => String(provider.name).toLowerCase() === candidate.station,
      );
      if (providerIndex >= 0) port.markActive(providerIndex);
      port.logUsage(data.usage, {
        purpose: usagePurpose,
        provider: candidate.station,
        model: candidate.model,
      });
      // 把实际命中的档位随响应带回去——折叠日志与 summaryHistory 据此
      // 标出「兜到硅基流动」的批次（它会把亲密段净化成委婉语，日后要重折）
      data._providerMeta = { purpose: usagePurpose, provider: candidate.station, station: candidate.station, model: candidate.model };
      return data;
    } catch (error) {
      if (error?.code === 'HEARTBEAT_YIELD') throw error;
      if (error?.code === 'HELPER_QUOTA_WAIT' || port.recordQuota(candidate,error)) throw error;
      lastError = error;
      // 超时**不在同一档内重试**。抖动值得重试，超时不是抖动——
      // 它意味着这一档此刻就是慢的，再等一个 600 秒只是把总时长翻倍。实测
      // 上午 zhipu 反复「第 1/2 次失败，同站重试」再「第 2/2 次失败」，
      // 每次都白等两个满额超时才换档。直接换下一档。
      const timedOut = isTimeoutProviderError(error);
      const retry = !timedOut
        && isRetryableProviderError(error)
        && attempt < port.maxAttempts;
      port.log(`[provider] 折叠链 ${candidate.station} 第 ${attempt}/${port.maxAttempts} 次失败${retry ? '，同站重试' : timedOut ? '，超时不重试直接换档' : '，换下一档'}：${describeProviderError(error)}`);
      if (retry) {
        const delayMs = Math.min(400 * (2 ** (attempt - 1)), remainingAttemptMs());
        if (delayMs > 0) await sleep(delayMs);
      } else break;
    }
  }
  throw lastError || new Error(`折叠链 ${candidate.station} 无可用响应`);
}

module.exports = { callConfiguredFoldEndpoint, callConfiguredFoldProvider };

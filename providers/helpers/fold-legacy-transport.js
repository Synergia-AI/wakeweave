// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');
const { providerFailureDetails } = require('../openai-compatible/provider-http-diagnostics.js');

const { DEFAULT_BACKGROUND_TIMEOUT_MS } = require('./provider-background-transport.js');
const { describeProviderError, isRetryableProviderError } = require('../openai-compatible/provider-error-classification.js');
const { sleep } = require('../openai-compatible/provider-request-timing.js');
const { requestFoldCandidate } = require('./fold-request.js');

async function callLegacyFoldChain(messages, maxTokens, usagePurpose, port) {
  // 折叠专用端点最优先；失败回落到渠道 provider 链，链再败
  // 由 appendTurn 的连败≥3 机械速记兜底——三层纵深，宁可粗糙绝不蒸发
  const foldEndpointCircuitOpen = (
    port.endpoint()
    && Date.now() < Number(port.endpointDisabledUntil() || 0)
  );
  if (
    port.endpoint()
    && !foldEndpointCircuitOpen
    && Number(port.endpointDisabledUntil() || 0) > 0
  ) {
    port.markEndpointHealthy();
    port.log('[provider] 折叠专用端点冷却结束，恢复一次探测');
  }
  // 折叠专用端点加重试。原来一次失败就直接回落渠道链——而中转站会
  // 偶发抛 openai_error（真因在上游，站点侧不可见），抖一下就整轮折叠作废。对话
  // 请求本来就有 providerMaxAttempts 次重试，折叠没有，这是不对称的脆弱。
  // 只对可重试错误（网络/超时/5xx/通用 openai_error）重试，认证与内容审核类直接放弃。
  let quotaWait;
  let foldAttempt = 0;
  const foldMaxAttempts = Math.max(1, Number(port.maxAttempts) || 2);
  while (port.endpoint() && !foldEndpointCircuitOpen && foldAttempt < foldMaxAttempts) {
    foldAttempt += 1;
    try {
      const data = await port.withPermit(
        usagePurpose,
        foldAttempt,
        async () => {
          const foldEndpoint = port.endpoint();
          port.assertQuota({ provider: foldEndpoint });
          const parsed = await requestFoldCandidate({
            provider: foldEndpoint, model: foldEndpoint.model, messages, maxTokens,
            reasoningEffort: port.reasoningEffort, withThinking: true,
            requestTimeoutMs: port.backgroundTimeoutMs || DEFAULT_BACKGROUND_TIMEOUT_MS,
            backgroundTimeoutMs: port.backgroundTimeoutMs,
          });
          port.assertUsable(parsed, usagePurpose, 'fold-endpoint', foldEndpoint.model, 'fold-endpoint');
          return parsed;
        },
        port.inputChars(messages),
        // 等位最多占这一档份额的一半：等不到就跳过，把剩下的时间留给别的档，
        // 而不是先白等 10 分钟再开始跑。
        Math.max(1000, Math.floor((port.backgroundTimeoutMs || DEFAULT_BACKGROUND_TIMEOUT_MS) / 2)),
      );
      port.logUsage(data.usage, {
        purpose: usagePurpose,
        provider: 'fold-endpoint',
        model: port.endpoint().model,
      });
      data._providerMeta = { purpose: usagePurpose, provider: 'fold-endpoint', station: 'fold-endpoint', model: port.endpoint().model };
      port.markEndpointHealthy();
      return data;
    } catch (error) {
      if (error?.code === 'HEARTBEAT_YIELD') throw error;
      if (error?.code === 'HELPER_QUOTA_WAIT' || port.recordQuota({provider:port.endpoint()},error)) {
        quotaWait = error;
        break;
      }
      // 可重试的：网络/超时/5xx/中转站通用 openai_error。认证失败、内容审核、
      // 余额不足这些重试多少次都一样，直接放弃省钱。
      const retryable = isRetryableProviderError(error)
        || /openai_error/i.test(String(providerFailureDetails(error).message || ''));
      if (retryable && foldAttempt < foldMaxAttempts) {
        port.log(
          `[provider] 折叠专用端点第 ${foldAttempt}/${foldMaxAttempts} 次失败，重试：${diagnosticError(error)}`,
        );
        continue;
      }
      port.markEndpointFailed('期间直接走渠道 fold 链');
      port.log(`[provider] 折叠专用端点失败，回落渠道 fold 链：${describeProviderError(error)}`);
      break;
    }
  }
  let lastError;
  for (const index of port.order()) {
    const provider = port.providers[index];
    for (let attempt = 1; attempt <= port.maxAttempts; attempt++) try {
      port.assertQuota({provider});
      const data = await requestFoldCandidate({
        provider, model: provider.foldModel, messages, maxTokens,
        reasoningEffort: port.reasoningEffort,
        requestTimeoutMs: port.backgroundTimeoutMs || DEFAULT_BACKGROUND_TIMEOUT_MS,
        backgroundTimeoutMs: port.backgroundTimeoutMs,
      });
      port.markActive(index);
      port.logUsage(data.usage, {
        purpose: usagePurpose,
        provider: provider.name,
        model: provider.foldModel,
      });
      data._providerMeta = { purpose: usagePurpose, provider: provider.name, station: provider.name, model: provider.foldModel };
      return data;
    } catch (error) {
      if (error?.code === 'HEARTBEAT_YIELD') throw error;
      if (error?.code === 'HELPER_QUOTA_WAIT' || port.recordQuota({provider},error)) {
        quotaWait = !quotaWait || error.retryAt < quotaWait.retryAt ? error : quotaWait;
        break;
      }
      lastError = error;
      const retry = isRetryableProviderError(error) && attempt < port.maxAttempts;
      port.log(`[provider] ${provider.name} fold 第 ${attempt}/${port.maxAttempts} 次失败${retry ? '，同 provider 重试' : port.providers.length > 1 ? '，尝试下一个显式候选' : ''}：${diagnosticError(error)}`);
      if (retry) await sleep(400 * (2 ** (attempt - 1)));
      else break;
    }
  }
  throw lastError || quotaWait || new Error('没有可用 fold provider');
}

module.exports = { callLegacyFoldChain };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { fetchWithToolSignatureRetry } = require('./tool-signature-protocol.js');
const { createSseAccumulator } = require('./sse-accumulator.js');
const { providerErrorText, providerResponseError } = require('./provider-http-diagnostics.js');
const { markProviderFetchOutcome } = require('../../core/turn/heartbeat-usage-context');
const { isRetryableProviderError, isProviderTimeoutError } = require('./provider-error-classification.js');
const { createIdleTimeout, heartbeatAbort, providerSignal, providerRetrySleep } = require('./provider-request-timing.js');
const { readProviderErrorBody } = require('./provider-response-reader.js');
const { currentModelOutbound } = require('../../core/transport/model-outbound.js');

async function streamChat(messages, tools, onContent, modelOverride, routing, port) {
  let accepted;
  let acceptedDeltas;
  let lastError;
  for (const index of port.order(routing)) {
    const provider = port.providers[index];
    for (let attempt = 1; attempt <= port.maxAttempts; attempt++) {
      const idle = createIdleTimeout(port.timeoutMs);
      let observedResponse = null;
      let observedUsage = null;
      let observedOutcomeFinalized = false;
      try {
        const res = await fetchWithToolSignatureRetry(provider.url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json', ...provider.extraHeaders },
          body: JSON.stringify({
            model: modelOverride || provider.model, messages, tools,
            parallel_tool_calls: tools ? false : undefined,
            max_tokens: Number(routing.maxOutputTokens) || 8000, stream: true, stream_options: { include_usage: true },
          }),
          signal: providerSignal(idle.signal, routing),
        });
        observedResponse = res;
        if (!res.ok) {
          markProviderFetchOutcome(res, {
            outcome: 'provider_error',
            errorCode: res.status,
          });
          const { raw, data } = await readProviderErrorBody(res).catch(error => {
            if (error?.code === 'MODEL_RESPONSE_TOO_LARGE') throw error;
            return { raw: '', data: null };
          });
          const message = providerErrorText(res.status, data, raw);
          throw providerResponseError({ station: provider.stationKey || provider.name, status: res.status, message });
        }
        // Deltas are candidate-local until the body is complete. The outer ask
        // already buffers output until final acceptance; failed provider text
        // must never contaminate that transaction buffer or another provider.
        const deltas = [];
        const accumulator = createSseAccumulator({
          providerError: upstream => providerResponseError({ station: provider.stationKey || provider.name,
            message: upstream.message || 'OpenRouter 流式响应报错', status: res.status, attachStatus: false }),
          onContent: (delta) => deltas.push(delta),
          onProgress: () => idle.touch(),
        });
        const feed = (line) => {
          if (line.trim().startsWith('data:')) {
            try { const data = JSON.parse(line.trim().slice(5)); if (data?.usage) { observedUsage = data.usage; markProviderFetchOutcome(res, { outcome: 'usage_received', usage: observedUsage, usagePresent: true }); } } catch (_) {}
          }
          accumulator.feedLine(line);
        };
        await currentModelOutbound().readStream(res, feed);
        const { content, toolCalls, finishReason, usage, sawDone } = accumulator.getResult();
        if (!finishReason && !sawDone) {
          markProviderFetchOutcome(res, {
            outcome: 'stream_incomplete',
            usagePresent: Boolean(usage),
          });
          observedOutcomeFinalized = true;
          throw new Error(`SSE 流未收到收尾信号即结束（已收 ${content.length} 字符），丢弃此候选`);
        }
        accepted = {
          choices: [{
            message: toolCalls ? { content: content || null, tool_calls: toolCalls } : { content },
            finish_reason: finishReason,
          }],
          usage,
          _providerMeta: {
            purpose: 'chat-stream', provider: provider.name,
            station: provider.stationKey || provider.name,
            stationLabel: provider.stationLabel || provider.stationKey || provider.name,
            model: modelOverride || provider.model,
          },
        };
        acceptedDeltas = deltas;
        markProviderFetchOutcome(res, {
          outcome: 'accepted',
          finishReason,
          usagePresent: Boolean(usage),
        });
        if (!routing.borrowOnce) port.markActive(index);
        break;
      } catch (error) {
        if (observedResponse) port.logUsage(observedUsage, { purpose: 'chat-stream', provider: provider.name, model: modelOverride || provider.model, candidatePhase: 'discarded' });
        if (observedResponse && observedResponse.ok && !observedOutcomeFinalized) {
          markProviderFetchOutcome(observedResponse, {
            outcome: 'stream_error',
            errorCode: error?.code || error?.name || 'stream_error',
          });
        }
        if (error?.code === 'HEARTBEAT_YIELD') throw error;
        heartbeatAbort(routing);
        lastError = error;
        const timedOut = isProviderTimeoutError(error);
        const retry = !timedOut
          && isRetryableProviderError(error)
          && attempt < port.maxAttempts;
        port.log(`[provider] ${provider.name} stream 第 ${attempt}/${port.maxAttempts} 次失败${retry ? '，同 provider 重试' : port.providers.length > 1 ? '，尝试下一个显式候选' : ''}：${diagnosticError(error)}`);
        if (retry) await providerRetrySleep(400 * (2 ** (attempt - 1)), routing);
        else break;
      } finally { idle.clear(); }
    }
    if (accepted) break;
  }
  if (!accepted) {
    const error = lastError || new Error('没有可用 stream provider');
    error.providerFailure = true;
    throw error;
  }
  // Callback failures are caller failures, not a reason to replay a provider.
  if (typeof onContent === 'function') for (const delta of acceptedDeltas) onContent(delta);
  return accepted;
}

module.exports = { streamChat };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { observeProviderFetch } = require('../../core/turn/heartbeat-usage-context');
const { readProviderJson } = require('../openai-compatible/provider-response-reader.js');
const { backgroundFetchInit } = require('./provider-background-transport.js');
const { providerErrorText, providerResponseError } = require('../openai-compatible/provider-http-diagnostics.js');

async function requestFoldCandidate({
  provider, model, messages, maxTokens, reasoningEffort,
  withThinking = false, requestTimeoutMs, backgroundTimeoutMs,
}) {
  const hasStationExtraBody = Boolean(provider.extraBody && typeof provider.extraBody === 'object');
  const response = await observeProviderFetch(provider.url, backgroundFetchInit({
    method: 'POST',
    headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json', ...provider.extraHeaders },
    body: JSON.stringify({
      model,
      messages,
      ...(maxTokens ? { max_tokens: maxTokens } : {}),
      ...(withThinking && provider.thinking ? { thinking: provider.thinking } : {}),
      ...(hasStationExtraBody ? provider.extraBody : (reasoningEffort ? { reasoning_effort: reasoningEffort } : {})),
    }),
    signal: AbortSignal.timeout(requestTimeoutMs),
  }, backgroundTimeoutMs));
  const data = await readProviderJson(response, provider.stationKey || provider.name);
  if (!response.ok || data?.error || !data) {
    throw providerResponseError({ station: provider.stationKey || provider.name, status: response.status,
      message: providerErrorText(response.status, data), providerCode: data?.error?.code || data?.error?.type });
  }
  return data;
}

module.exports = { requestFoldCandidate };

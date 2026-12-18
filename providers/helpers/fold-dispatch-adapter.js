// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { foldInputChars } = require('./fold-endpoint-permit.js');
const { callConfiguredFoldEndpoint, callConfiguredFoldProvider } = require('./fold-configured-transport.js');
const { callConfiguredFoldChain } = require('./fold-provider-chain.js');
const { callLegacyFoldChain } = require('./fold-legacy-transport.js');

// Quota, route health and accounting each retain their own state. The
// transport adapter binds them to both the configured and older fold paths.
function commonPorts(client, acceptOutput) {
  return {
    maxAttempts: client.providerMaxAttempts,
    backgroundTimeoutMs: client.backgroundTimeoutMs,
    reasoningEffort: client.foldReasoningEffort,
    assertQuota: spec => client.helperQuota.assertAdmission(spec),
    recordQuota: (spec, error) => client.helperQuota.record(spec, error),
    logUsage: (usage, meta) => client._logUsage(usage, meta),
    assertUsable: (data, purpose, provider, model, station) => {
      client._logSafetyBlockedUsage(data, purpose, provider, model);
      acceptOutput(data, station);
    },
    log: message => client.log(message),
    markEndpointHealthy: () => client.foldRouteHealth.markEndpointHealthy(),
    markEndpointFailed: nextStep => client.foldRouteHealth.markEndpointFailed(nextStep),
  };
}

function endpointPorts(client) {
  return { withPermit: (...args) => client._withFoldEndpointPermit(...args), inputChars: foldInputChars };
}

function providerPorts(client) {
  return { providers: client.providers, markActive: index => client._markActiveProvider(index) };
}

function requestConfiguredEndpoint(client, acceptOutput, request) {
  const { candidate, messages, maxTokens, purpose, remainingMs } = request;
  return client._withProviderRequestAccounting(purpose, () =>
    callConfiguredFoldEndpoint(candidate, messages, maxTokens, purpose, remainingMs, {
      ...commonPorts(client, acceptOutput),
      ...endpointPorts(client),
      endpointIsCooling: () => client.foldRouteHealth.endpointIsCooling(),
    }));
}

function requestConfiguredProvider(client, acceptOutput, request) {
  const { candidate, messages, maxTokens, purpose, remainingMs } = request;
  return client._withProviderRequestAccounting(purpose, () =>
    callConfiguredFoldProvider(candidate, messages, maxTokens, purpose, remainingMs, {
      ...commonPorts(client, acceptOutput),
      ...providerPorts(client),
    }));
}

function dispatchConfiguredChain(client, messages, maxTokens, purpose, chain) {
  return callConfiguredFoldChain(messages, maxTokens, purpose, chain, {
    budgetMs: client.foldChainBudgetMs,
    resolve: spec => client._configuredFoldCandidate(spec),
    isCooling: spec => client.foldRouteHealth.tierIsCooling(spec),
    markSucceeded: spec => client.foldRouteHealth.markTierSucceeded(spec),
    markFailed: spec => client.foldRouteHealth.markTierFailed(spec),
    callEndpoint: (...args) => client._callConfiguredFoldEndpoint(...args),
    callProvider: (...args) => client._callConfiguredFoldProvider(...args),
    log: message => client.log(message),
  });
}

function dispatchFold(client, acceptOutput, messages, { maxTokens, usagePurpose = 'fold' } = {}) {
  return client._withProviderRequestAccounting(usagePurpose, async () => {
    // 未配置输出上限时，保留供应商的默认行为。
    const explicit = Number(maxTokens);
    const bounded = Number.isFinite(explicit) && explicit > 0 ? Math.trunc(explicit) : client.foldMaxTokens;
    if (client.foldModelChain.length) return client._callConfiguredFoldChain(messages, bounded, usagePurpose);
    return callLegacyFoldChain(messages, bounded, usagePurpose, {
      ...commonPorts(client, acceptOutput),
      ...endpointPorts(client),
      ...providerPorts(client),
      endpoint: () => client.foldEndpoint,
      endpointDisabledUntil: () => client.foldRouteHealth.endpointStatus().disabledUntil,
      order: () => client._providerOrder(),
    });
  });
}

module.exports = { requestConfiguredEndpoint, requestConfiguredProvider, dispatchConfiguredChain, dispatchFold };

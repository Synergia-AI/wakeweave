// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

async function requestSemanticVerification(messages, verifierModel, purpose, route) {
  if (route.hasDedicatedChain()) {
    // Semantic verification reuses the fold transport and budget, with its
    // own chain instead of borrowing the primary conversation route.
    const startedAt = Date.now();
    try {
      const data = await route.callDedicated(messages, purpose);
      route.log(`[semantic-verify] ${purpose} ok ${Date.now() - startedAt}ms station=${data?._providerMeta?.provider || '?'} model=${data?._providerMeta?.model || '?'} in=${data?.usage?.prompt_tokens ?? '?'} out=${data?.usage?.completion_tokens ?? '?'}`);
      return data;
    } catch (error) {
      route.log(`[semantic-verify] ${purpose} fail ${Date.now() - startedAt}ms ${diagnosticError(error)}`);
      throw error;
    }
  }
  const data = await route.callMain(
    messages,
    undefined,
    verifierModel || null,
    {
      // The configured alias belongs to the primary station; backups use
      // their own fold alias, or they can reject the primary station's name.
      overrideProviderName: route.primaryName() || null,
      fallbackModelPurpose: 'fold',
      helperQuota: true,
    },
  );
  route.logUsage(data?.usage, {
    purpose,
    provider: data?._providerMeta?.provider || 'newapi',
    model: data?._providerMeta?.model || verifierModel || route.model(),
  });
  return data;
}

module.exports = { requestSemanticVerification };

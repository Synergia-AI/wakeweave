// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const kinds = new Set(['auth', 'not_found', 'rate_limited', 'timeout', 'network', 'bad_response', 'needs_probe_model']);

function keepsSecret(text, apiKey) {
  return !apiKey || !text.includes(apiKey);
}

function checkedVerification(result, apiKey, at) {
  if (!result) return null;
  if (result.ok === true && ['models', 'tiny-request'].includes(result.method) && Array.isArray(result.models)) {
    const models = [...new Set(result.models.filter((model) =>
      typeof model === 'string' && model.trim() && !/[\r\n\0]/.test(model) && keepsSecret(model, apiKey)))];
    return { ok: true, method: result.method, models, at, error: null };
  }
  const kind = kinds.has(result.error?.kind) ? result.error.kind : 'bad_response';
  const { status } = result.error || {};
  const error = { kind, ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {}) };
  return { ok: false, method: null, models: [], at, error,
    ...(result.needsProbeModel === true && { needsProbeModel: true }) };
}

function stationView(station, apiKey, source = 'library') {
  const verification = station.verification;
  const { id, label, baseUrl, apiStyle, models } = station;
  return {
    id, label, baseUrl, apiStyle, source,
    keyHint: apiKey?.length > 4 ? '…' + apiKey.slice(-4) : '…',
    models: [...models],
    status: (source === 'builtin' && baseUrl) || (apiKey && verification?.ok) ? 'ok'
      : verification ? 'failed' : 'unverified',
    verification: verification ? structuredClone(verification) : null,
    ...(station.lastVerification && { lastVerification: structuredClone(station.lastVerification) }),
  };
}

module.exports = { checkedVerification, keepsSecret, stationView };

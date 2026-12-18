// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { currentModelOutbound } = require('../../../core/transport/model-outbound.js');

function errorKind(status) {
  if (status === 401 || status === 403) return 'auth';
  if (status === 404 || status === 405 || status === 501) return 'not_found';
  if (status === 429) return 'rate_limited';
  return 'bad_response';
}

function failed(kind, status) {
  return { ok: false, method: null, models: [], error: { kind, ...(status === undefined ? {} : { status }) } };
}

function createDefaultVerifier({ timeoutMs = 8_000, outbound } = {}) {
  async function request(url, init, signal) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const policy = outbound || currentModelOutbound();
    try {
      const response = await policy.request(url, {
        ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      }, 'verify');
      if (!response.ok) {
        if (response.body) void response.body.cancel().catch(() => {});
        return { failure: failed(errorKind(response.status), response.status) };
      }
      try {
        return { data: await policy.readJson(response, 'verify'), status: response.status };
      } catch (error) {
        if (!(error instanceof SyntaxError) && error.code !== 'MODEL_RESPONSE_TOO_LARGE') throw error;
        return { failure: failed('bad_response', response.status) };
      }
    } catch {
      return { failure: failed(timeout.aborted || signal?.reason?.name === 'TimeoutError' ? 'timeout' : 'network') };
    }
  }

  return {
    async verify({ baseUrl, apiKey, probeModel, signal }) {
      const at = new Date().toISOString();
      const headers = { Authorization: 'Bearer ' + apiKey };
      const models = await request(baseUrl + '/models', { headers }, signal);
      const data = models.data;
      const emptyList = Array.isArray(data?.data) && !data.error && data.data.length === 0;
      if (Array.isArray(data?.data) && data.data.length > 0 && !data.error
          && data.data.every((model) => typeof model?.id === 'string' && model.id.trim())) {
        return { ok: true, method: 'models', models: [...new Set(data.data.map(({ id }) => id.trim()))], at, error: null };
      }
      if (!probeModel || signal?.aborted) {
        const failure = models.failure || failed('bad_response', models.status);
        if (!signal?.aborted && (failure.error.kind === 'not_found' || emptyList)) {
          failure.error.kind = 'needs_probe_model';
        }
        const { kind, status } = failure.error;
        const needsProbeModel = !signal?.aborted && (kind === 'auth'
          || (kind === 'bad_response' && status >= 200 && status < 300));
        return { ...failure, at, ...(needsProbeModel && { needsProbeModel }) };
      }
      const chat = await request(baseUrl + '/chat/completions', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: probeModel, max_tokens: 1, messages: [{ role: 'user', content: 'Hi' }] }),
      }, signal);
      if (chat.data?.choices?.[0]?.message && !chat.data.error) {
        return { ok: true, method: 'tiny-request', models: [probeModel], at, error: null };
      }
      return { ...(chat.failure || failed('bad_response', chat.status)), at };
    },
  };
}

const defaultVerifier = createDefaultVerifier();
module.exports = { defaultVerifier, createDefaultVerifier };

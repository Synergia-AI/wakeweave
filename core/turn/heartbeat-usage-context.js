// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const { performance } = require('node:perf_hooks');
const { runMemoryModelIO } = require('../transport/memory-model-stop.js');
const { currentModelOutbound } = require('../transport/model-outbound.js');
const context = new AsyncLocalStorage();
const providerAttemptContext = new AsyncLocalStorage();
const PROVIDER_ATTEMPT_BINDING = Symbol('providerAttemptBinding');

// A causal async scope, never a global "last heartbeat". Background work born
// inside this ask retains its real origin even after the next ask has started.
function currentHeartbeatUsage() { return context.getStore() ?? null; }
function withHeartbeatUsage(runtime, operation) { return context.run(runtime, operation); }
function currentProviderAttemptRecorder() { return providerAttemptContext.getStore() ?? null; }
function withProviderAttemptRecorder(recorder, operation) {
  if (!recorder || typeof recorder.recordProviderTransport !== 'function') return operation();
  return providerAttemptContext.run(recorder, operation);
}

function heartbeatReadStop(runtime = currentHeartbeatUsage()) {
  const reason = runtime?.boundary?.() || (runtime?.readSignal?.aborted
    ? runtime.readSignal.reason?.stopReason || 'owner_returned' : null);
  if (!reason) return null;
  const error = new Error('heartbeat background read stopped');
  error.code = 'HEARTBEAT_YIELD'; error.stopReason = reason;
  return error;
}

// Observe actual HTTP starts and receipt of headers, not inferred billing or
// complete body acceptance. Response stays untouched; owner and timeout signals combine.
async function observeProviderFetch(url, init) {
  const runtime = currentHeartbeatUsage();
  const recorder = currentProviderAttemptRecorder();
  const heartbeatRecords = typeof runtime?.recordProviderTransport === 'function';
  const genericRecords = typeof recorder?.recordProviderTransport === 'function';
  const send = (request) => runMemoryModelIO(signal => currentModelOutbound().request(url,
    signal === request?.signal ? request : { ...request, signal }), request?.signal);
  if (!heartbeatRecords && !genericRecords) return send(init);
  const before = heartbeatRecords ? heartbeatReadStop(runtime) : null;
  if (before) throw before;
  const request = runtime?.readSignal ? { ...init,
    signal: init?.signal ? AbortSignal.any([init.signal, runtime.readSignal]) : runtime.readSignal } : init;
  let model = null;
  try { const body = JSON.parse(init?.body); if (typeof body.model === 'string') model = body.model; } catch (_) {}
  const heartbeatAttemptId = heartbeatRecords
    ? runtime.recordProviderTransport({ phase: 'start', model })
    : null;
  const genericAttemptId = genericRecords
    ? recorder.recordProviderTransport({ phase: 'start', model, url })
    : null;
  const started = performance.now();
  let response;
  try { response = await send(request); }
  catch (error) {
    const event = { phase: 'end', outcome: 'transport_error',
      elapsedMs: Math.max(0, performance.now() - started), errorCode: String(error?.code || error?.name || 'transport_error') };
    if (heartbeatRecords) runtime.recordProviderTransport({ ...event, attemptId: heartbeatAttemptId });
    if (genericRecords) recorder.recordProviderTransport({ ...event, attemptId: genericAttemptId });
    throw (heartbeatRecords ? heartbeatReadStop(runtime) : null) || error;
  }
  const event = { phase: 'end', outcome: 'headers_received',
    elapsedMs: Math.max(0, performance.now() - started),
    httpStatus: Number.isInteger(response.status) ? response.status : null };
  if (heartbeatRecords) runtime.recordProviderTransport({ ...event, attemptId: heartbeatAttemptId });
  if (genericRecords) {
    recorder.recordProviderTransport({ ...event, attemptId: genericAttemptId });
    try {
      Object.defineProperty(response, PROVIDER_ATTEMPT_BINDING, {
        configurable: false,
        enumerable: false,
        value: { recorder, attemptId: genericAttemptId, startedAt: started },
      });
    } catch (_) { /* Exotic Response polyfills can be non-extensible; the start/end timeline still survives. */ }
  }
  return response;
}

function markProviderFetchOutcome(response, metadata = {}) {
  const binding = response?.[PROVIDER_ATTEMPT_BINDING];
  if (!binding || typeof binding.recorder?.recordProviderTransport !== 'function') return;
  binding.recorder.recordProviderTransport({
    phase: 'result',
    attemptId: binding.attemptId,
    // 耗时原来只量到响应头，流式正文流多久不算，配电室会把慢站看成快站。记结果这一刻补上整次的耗时。
    ...(Number.isFinite(binding.startedAt) ? { elapsedMs: Math.max(0, performance.now() - binding.startedAt) } : {}),
    outcome: String(metadata.outcome || 'unknown'),
    finishReason: metadata.finishReason == null ? null : String(metadata.finishReason),
    usagePresent: metadata.usagePresent === true,
    ...(Object.hasOwn(metadata, 'usage') ? { usage: metadata.usage } : {}),
    errorCode: metadata.errorCode == null ? null : String(metadata.errorCode).slice(0, 80),
  });
}

module.exports = {
  currentHeartbeatUsage,
  withHeartbeatUsage,
  currentProviderAttemptRecorder,
  withProviderAttemptRecorder,
  observeProviderFetch,
  markProviderFetchOutcome,
  heartbeatReadStop,
};

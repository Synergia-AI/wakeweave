// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { currentProviderAttemptRecorder, withProviderAttemptRecorder } = require('../../core/turn/heartbeat-usage-context');
const { rotateIfLarge } = require('./provider-usage-log.js');

function accountingProvider(url, providers, foldEndpoint, registry) {
  return (providers || []).find((p) => p.url === url || p.url.replace(/\/chat\/completions\/?$/, '/models') === url)
    || (foldEndpoint?.url === url ? { ...foldEndpoint, name: 'fold-endpoint' } : null)
    || [...(registry?.values() || [])].find((p) => p.url === url);
}

async function accountProviderRequests(purpose, operation, { owner, resolveProvider, append }) {
  const parent = currentProviderAttemptRecorder();
  if (parent?.requestAccountingClient === owner) return operation();
  const attempts = new Map();
  const recorder = {
    requestAccountingClient: owner,
    recordProviderTransport: (event) => {
      if (event.phase === 'start') {
        const parentId = parent?.recordProviderTransport(event) ?? null;
        const id = randomUUID();
        const provider = resolveProvider(event.url);
        const entry = { requestId: id, purpose: purpose || 'provider', provider: provider?.name || 'unregistered',
          station: provider?.stationKey || provider?.name || null, model: event.model || null,
          outcome: 'started', httpStatus: null, usage: null, usageKnown: false,
          costKnown: false, startedAt: Date.now(), parentId };
        attempts.set(id, entry);
        append({ phase: 'start', requestId: id, purpose: entry.purpose,
          provider: entry.provider, station: entry.station, model: entry.model, outcome: 'started', usageKnown: false, costKnown: false, usage: null });
        return id;
      }
      const entry = attempts.get(event.attemptId);
      if (!entry) return null;
      if (parent) parent.recordProviderTransport({ ...event, attemptId: entry.parentId });
      entry.lastObservedAt = Date.now();
      if (event.outcome) entry.outcome = event.outcome;
      if (event.httpStatus != null) entry.httpStatus = event.httpStatus;
      if (event.errorCode != null) entry.errorCode = String(event.errorCode).slice(0, 80);
      if (event.finishReason != null) entry.finishReason = event.finishReason;
      if (Object.hasOwn(event, 'usage')) {
        const raw = event.usage;
        const usage = { ...entry.usage };
        for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens', 'input_tokens', 'output_tokens', 'cached_tokens', 'cost']) {
          if (typeof raw?.[key] === 'number' && Number.isFinite(raw[key])) usage[key] = raw[key];
        }
        for (const key of ['prompt_tokens_details', 'completion_tokens_details', 'input_tokens_details', 'output_tokens_details', 'cost_details']) {
          const detail = { ...entry.usage?.[key] };
          for (const name of ['cached_tokens', 'reasoning_tokens', 'audio_tokens', 'text_tokens', 'accepted_prediction_tokens', 'rejected_prediction_tokens', 'image_tokens', 'upstream_inference_cost', 'upstream_inference_prompt_cost', 'upstream_inference_completions_cost', 'input_cost', 'output_cost']) {
            if (typeof raw?.[key]?.[name] === 'number' && Number.isFinite(raw[key][name])) detail[name] = raw[key][name];
          }
          if (Object.keys(detail).length) usage[key] = detail;
        }
        if (Object.keys(usage).length && JSON.stringify(usage) !== JSON.stringify(entry.usage)) {
          entry.usage = usage; entry.usageKnown = true;
          entry.costKnown = Object.hasOwn(usage, 'cost') || Boolean(usage.cost_details && Object.keys(usage.cost_details).length);
          append({ phase: 'usage', requestId: entry.requestId,
            purpose: entry.purpose, provider: entry.provider, station: entry.station,
            model: entry.model, outcome: entry.outcome, httpStatus: entry.httpStatus,
            usageKnown: true, costKnown: entry.costKnown, usage });
        }
      }
      return event.attemptId;
    },
  };
  try { return await withProviderAttemptRecorder(recorder, operation); }
  finally {
    for (const entry of attempts.values()) {
      const { startedAt, parentId, lastObservedAt, ...record } = entry;
      append({ phase: 'end', ...record, elapsedMs: Math.max(0, (lastObservedAt ?? Date.now()) - startedAt) });
    }
  }
}

const REQUEST_LOG_ROTATE_BYTES = 32 * 1024 * 1024;

function appendProviderRequest(record, usageLogFile, log) {
  if (!usageLogFile) return;
  const file = `${usageLogFile}.requests.jsonl`;
  try {
    // 超过 32 MiB 带互斥锁滚动保留一份 .1，避免双进程并发轮转互相覆写历史。
    rotateIfLarge(file, REQUEST_LOG_ROTATE_BYTES);
    const fd = fs.openSync(file, 'a+', 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
      const size = fs.fstatSync(fd).size; const last = Buffer.alloc(1);
      if (size) fs.readSync(fd, last, 0, 1, size - 1);
      const bytes = Buffer.from(`${size && last[0] !== 10 ? '\n' : ''}${JSON.stringify({ schemaVersion: 1, at: new Date().toISOString(), ...record })}\n`);
      for (let written = 0; written < bytes.length;) {
        const count = fs.writeSync(fd, bytes, written, bytes.length - written);
        if (count <= 0) throw Object.assign(new Error('request journal short write'), { code: 'PROVIDER_REQUEST_SHORT_WRITE' });
        written += count;
      }
      // 非交易诊断日志不再每条主线程同步 fsyncSync（避免拖慢主事件循环）。
    } finally { fs.closeSync(fd); }
  } catch (error) {
    try { log(`[provider-request-accounting] journal_append_failed:${diagnosticError(error)}`); } catch (_) {}
  }
}

module.exports = { accountProviderRequests, accountingProvider, appendProviderRequest };

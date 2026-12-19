// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { setTimeout: sleep } = require('node:timers/promises');
const { HelperQuotaStore, isQuotaExhausted, stationForUrl } = require('./helper-quota-store.js');
const { createTaskDrain, waitUntil } = require('../../core/session/maintenance-drain');
const { observeProviderFetch } = require('../../core/turn/heartbeat-usage-context');
const { backgroundFetchInit } = require('./provider-background-transport.js');
const { readProviderJson } = require('../openai-compatible/provider-response-reader.js');
const { requestSignal, waitForRead } = require('../../core/transport/worker-stop.js');

const PROBE_INTERVAL_MS = 60_000;
const PROBE_TIMEOUT_MS = 30_000;
const RELEASE_RETRY_MS = 100;
// 给引擎关闭与进程锁收尾留出同一个停机期限内的时间。
const RELEASE_STOP_MARGIN_MS = 100;

class HelperQuotaRuntime {
  #file;
  #now;
  #account;
  #log;
  #store;
  #candidates = new Map();
  #timer;
  #running = false;
  #activeProbe;
  #paused = false;
  #closed = false;
  #work = createTaskDrain();

  constructor({ file, now, account, log }) {
    this.#file = file;
    this.#now = now;
    this.#account = account;
    this.#log = log;
  }

  get closed() { return this.#closed; }
  get paused() { return this.#paused; }

  #database() {
    return this.#store ||= new HelperQuotaStore(this.#file, this.#now);
  }

  register(candidate) {
    let station;
    try { station = stationForUrl(candidate.provider.url, candidate.provider.apiKey); }
    catch { return null; }
    if (!this.#candidates.has(station)) this.#candidates.set(station, candidate);
    return station;
  }

  assertAdmission(candidate) {
    const station = this.register(candidate);
    if (!station) throw new Error('invalid helper provider URL');
    const admission = this.#database().admission(station);
    if (!admission.allowed) {
      const error = new Error('helper station quota unavailable until recovery probe');
      error.code = 'HELPER_QUOTA_WAIT';
      error.retryAt = admission.until;
      error.foldCandidateSkipped = true;
      throw error;
    }
  }

  record(candidate, error) {
    if (!isQuotaExhausted(error)) return false;
    const station = this.register(candidate);
    error.retryAt = this.#database().disable(station);
    error.code = 'HELPER_QUOTA_WAIT';
    return true;
  }

  startProbeTimer() {
    clearInterval(this.#timer);
    this.#timer = setInterval(() => {
      this.track(this.probe()).catch(() => this.#log('[helper-quota] probe state unavailable'));
    }, PROBE_INTERVAL_MS);
    this.#timer.unref();
  }

  pause() {
    this.#paused = true;
    clearInterval(this.#timer);
  }

  async stopProbe({ deadline = performance.now() } = {}) {
    this.pause();
    const active = this.#activeProbe;
    if (!active) return;
    this.#activeProbe = null;
    active.controller.abort();
    const retryUntil = deadline - RELEASE_STOP_MARGIN_MS;
    let lastDiagnostic;
    for (;;) {
      try {
        this.#database().releaseProbe(active.station, active.ticket, { waitForLock: false });
        return;
      } catch (error) {
        // SQLite 固定错误仍须区分等锁、存储只读和空间不足。
        const diagnostic = ['database is locked', 'attempt to write a readonly database',
          'database or disk is full'].includes(error.message) ? error.message : diagnosticError(error);
        if (diagnostic !== lastDiagnostic) this.#log(`[helper-quota] 停机归还探测租约失败：${diagnostic}`);
        lastDiagnostic = diagnostic;
        const remaining = retryUntil - performance.now();
        if (error.code !== 'ERR_SQLITE_ERROR' || remaining <= 0) break;
        await sleep(Math.min(RELEASE_RETRY_MS, remaining));
        if (this.#closed || performance.now() >= retryUntil) break;
      }
    }
    this.#log('[helper-quota] 停机未能归还探测租约，租约将走既有失主恢复');
  }

  resume() {
    if (!this.#paused || this.#closed) return false;
    this.#paused = false;
    this.startProbeTimer();
    return true;
  }

  track(task) {
    return this.#work.track(task);
  }

  async drain() {
    await waitUntil(() => !this.#running);
    await this.#work.drain();
  }

  close(onClosing) {
    this.#closed = true;
    clearInterval(this.#timer);
    // The group-route timer is cancelled after observing closed, before the DB closes.
    onClosing?.();
    this.#store?.close();
  }

  async probe() {
    return this.#account('helper-quota-probe', async () => {
      if (this.#closed || this.#paused || this.#running) return;
      this.#running = true;
      try {
        for (const [station, candidate] of this.#candidates) {
          if (this.#closed) break;
          const ticket = this.#database().claimProbe(station);
          if (!ticket) continue;
          const controller = new AbortController();
          this.#activeProbe = { station, ticket, controller };
          let success = false;
          let quotaAnswer = false;
          try {
            const response = await waitForRead(observeProviderFetch(candidate.provider.url, backgroundFetchInit({
              method: 'POST',
              headers: {
                Authorization: `Bearer ${candidate.provider.apiKey}`,
                'Content-Type': 'application/json',
                ...candidate.provider.extraHeaders,
              },
              body: JSON.stringify({
                model: candidate.model, messages: [{ role: 'user', content: 'Reply OK.' }], max_tokens: 128,
                ...(candidate.provider.extraBody && typeof candidate.provider.extraBody === 'object' ? candidate.provider.extraBody : {}),
              }),
              signal: requestSignal(PROBE_TIMEOUT_MS, controller.signal),
            }, PROBE_TIMEOUT_MS)), controller.signal);
            const data = await waitForRead(readProviderJson(response), controller.signal);
            success = response.ok && !data?.error && Array.isArray(data?.choices) && data.choices.length > 0;
            // Match Hub helper_quota.py: explicit quota response waits 12h; 5xx or empty waits 15m.
            quotaAnswer = !success && ([401, 402, 403, 429].includes(response.status)
              || isQuotaExhausted(JSON.stringify(data?.error ?? data ?? '')));
          } catch (_) { /* Network failure or timeout: short wait, not evidence of quota exhaustion. */ }
          if (controller.signal.aborted) break;
          if (!this.#closed) this.#database().finishProbe(station, ticket, success, { quotaAnswer });
          this.#activeProbe = null;
        }
      } finally {
        this.#running = false;
      }
    });
  }
}

module.exports = { HelperQuotaRuntime };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const DEFAULT_TELEGRAM_TIMEOUT_MS = 40_000;
const LONG_POLL_GRACE_MS = 15_000;

function telegramRequestTimeoutMs(method, params = {}) {
  if (method !== 'getUpdates') return DEFAULT_TELEGRAM_TIMEOUT_MS;
  const serverTimeoutMs = Math.max(0, Number(params.timeout) || 0) * 1000;
  return Math.max(DEFAULT_TELEGRAM_TIMEOUT_MS, serverTimeoutMs + LONG_POLL_GRACE_MS);
}

async function sleep(ms) {
  // Node truncates delays above signed int32 to 1 ms; long retry_after values
  // must never wrap into immediate retries.
  for (let remaining = ms; remaining > 0;) {
    const part = Math.min(remaining, 2147483647);
    await new Promise((resolve) => setTimeout(resolve, part));
    remaining -= part;
  }
}

module.exports = {
  DEFAULT_TELEGRAM_TIMEOUT_MS,
  LONG_POLL_GRACE_MS,
  telegramRequestTimeoutMs,
  sleep,
};

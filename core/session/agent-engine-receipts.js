// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { serializeEngineError } = require('../contracts/engine-error-contract.js');
const { encodeFrame } = require('../contracts/engine-jsonl.cjs');

// A recoverable ask lives until the origin acknowledges the exact context.
// Its reply and reconnect waiters are private to the daemon's RPC transport.
function createAskReceipts({ recoverCommittedAsk, writeLine, maxEntries = 256, ttlMs = 10 * 60 * 1000, now = Date.now }) {
  const askResults = new Map();
  const limit = Math.max(1, Number(maxEntries) || 256);
  const ttl = Math.max(100, Number(ttlMs) || 10 * 60 * 1000);

  function prune() {
    const cutoff = now() - ttl;
    for (const [id, entry] of askResults) {
      if (entry.response && entry.completedAt <= cutoff && entry.waiters.size === 0) askResults.delete(id);
    }
    while (askResults.size > limit) {
      let evicted = false;
      for (const [id, entry] of askResults) {
        if (entry.response && entry.waiters.size === 0) { askResults.delete(id); evicted = true; break; }
      }
      if (!evicted) break;
    }
  }

  function respond(socket, requestId, ok, extra = {}) {
    const response = { type: 'response', requestId, ok, ...extra };
    const line = encodeFrame(response);
    const entry = askResults.get(requestId);
    if (entry) {
      entry.response = response;
      entry.completedAt = now();
      for (const waiter of entry.waiters) {
        writeLine(waiter, line);
      }
      entry.waiters.clear();
    }
    writeLine(socket, line);
    prune();
  }

  function recover(socket, msg) {
    prune();
    const entry = askResults.get(msg.requestId);
    if (entry && entry.contextKey === JSON.stringify(msg.context || null)) {
      if (entry.response) writeLine(socket, encodeFrame(entry.response));
      else entry.waiters.add(socket);
    } else {
      const answerRecovery = (ok, extra) => {
        writeLine(socket, encodeFrame({ type: 'response', requestId: msg.requestId, ok, ...extra }));
      };
      Promise.resolve().then(() => recoverCommittedAsk(msg.context)).then((result) => {
        if (result) answerRecovery(true, result);
        else answerRecovery(false, { error: `原请求结果未知，需保留待核对：${msg.requestId}`, manualRetryOnly: true, toolSideEffects: true });
      }).catch((error) => answerRecovery(false, { ...serializeEngineError(error), manualRetryOnly: true, toolSideEffects: true }));
    }
  }

  function acknowledge(msg) {
    const entry = askResults.get(msg.requestId);
    if (entry?.response && entry.contextKey === JSON.stringify(msg.context || null)) askResults.delete(msg.requestId);
  }

  function register(msg) {
    prune();
    if (msg.recoverable === true && (msg.op || 'ask') === 'ask' && !askResults.has(msg.requestId)) {
      askResults.set(msg.requestId, { contextKey: JSON.stringify(msg.context || null), response: null, completedAt: 0, waiters: new Set() });
      prune();
    }
  }

  function forget(socket) {
    for (const entry of askResults.values()) entry.waiters.delete(socket);
  }

  function size() { return askResults.size; }

  return { respond, recover, acknowledge, register, forget, size };
}

module.exports = { createAskReceipts };

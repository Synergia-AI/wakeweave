// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

function createEngineReceipts({ inbox, engine }) {
  const headers = () => inbox.states.headers?.() ?? inbox.states.values();
  function reconcileSettledEngineAcks() {
    for (const state of headers()) {
      for (const recovery of state.engineAcks || []) acknowledgeSettledEngineResult(recovery);
    }
  }

  function acknowledgeSettledEngineResult(recovery) {
    if (!recovery?.requestId || typeof engine.ackAsk !== 'function') return;
    const unresolved = [...headers()].some(entry => entry.engineRecovery?.requestId === recovery.requestId
      && !(entry.engineAcks || []).some(item => item.requestId === recovery.requestId));
    if (!unresolved) {
      try { engine.ackAsk(recovery.requestId, recovery.context); }
      catch (error) { console.error(`[engine] 已落账结果的缓存释放未确认：${diagnosticError(error)}`); }
    }
  }
  return { acknowledgeSettledEngineResult, reconcileSettledEngineAcks };
}
module.exports = { createEngineReceipts };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { currentHeartbeatUsage } = require('../../core/turn/heartbeat-usage-context');

// 折叠输入的字符数（token 近似 = 字符/1.33）。
// 同时记录输入规模与耗时，超时时才能区分材料太大和上游本身偏慢。
function foldInputChars(messages) {
  try {
    return (Array.isArray(messages) ? messages : []).reduce((sum, m) => {
      const c = m?.content;
      if (typeof c === 'string') return sum + c.length;
      if (Array.isArray(c)) return sum + c.reduce((n, part) => n + String(part?.text || '').length, 0);
      return sum;
    }, 0);
  } catch (_) { return -1; }
}


async function withFoldEndpointPermit(pool, log, purpose, attempt, operation, inputChars, maxWaitMs) {
  const autonomous = currentHeartbeatUsage();
  const permit = await pool.acquire(maxWaitMs, autonomous?.readSignal);
  const startedAt = Date.now();
  let outcome = 'success';
  let status = null;
  try {
    const reason = autonomous?.boundary?.() || (autonomous?.readSignal?.aborted ? 'owner_returned' : null);
    if (reason) {
      const error = new Error('heartbeat permit operation stopped');
      error.code = 'HEARTBEAT_YIELD'; error.stopReason = reason;
      throw error;
    }
    return await operation();
  } catch (error) {
    outcome = 'error';
    status = Number(error?.status) || null;
    throw error;
  } finally {
    const elapsedMs = Date.now() - startedAt;
    log(
      `[fold-endpoint] purpose=${purpose} attempt=${attempt} wait_ms=${permit.waitMs} `
      + `in_flight=${permit.inFlight} elapsed_ms=${elapsedMs} outcome=${outcome} `
      + `status=${status || 'none'}`
      + (inputChars != null && inputChars >= 0
        ? ` input_chars=${inputChars} input_tokens_est=${Math.round(inputChars / 1.33)}`
        : ''),
    );
    permit.release();
  }
}

module.exports = { foldInputChars, withFoldEndpointPermit };

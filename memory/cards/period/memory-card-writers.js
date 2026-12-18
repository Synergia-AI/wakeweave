// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

/** @param {Array<import('../../../core/contracts/card-writer.js').CardWriter>} writers */
// Preserve the last error for the caller's single-writer fallback. A quota
// wait belongs to the entire operation and must immediately reach the caller.
function chainCardWriters(writers, log) {
  return async (messages, meta, options) => {
    let lastError;
    for (const [index, writer] of writers.entries()) {
      try {
        return await writer(messages, meta, options);
      } catch (error) {
        if (error?.code === 'HELPER_QUOTA_WAIT') throw error;
        lastError = error;
        if (index < writers.length - 1) {
          log(`[card-writer] 第 ${index + 1} 个写手没写成，换下一个：${diagnosticError(error)}`);
        }
      }
    }
    throw lastError;
  };
}

module.exports = { chainCardWriters };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const fs = require('node:fs');
const { fileLines } = require('../../core/durable/file-lines');

// Read only ledger files already registered by the real autonomous client.
// Results remain in that ledger; recovery returns temporary evidence inputs.
function readCompletedReceipts(file, wanted) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  const starts = new Map(), completed = new Map();
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('heartbeat_tool_recovery_not_file');
    for (const { raw } of fileLines(fd)) {
      const line = raw.toString('utf8');
      if (!line.trim()) continue;
      const record = JSON.parse(line);
      if (record.version !== 1 || typeof record.recordId !== 'string') throw new Error('heartbeat_tool_recovery_invalid_record');
      if (!wanted.has(record.recordId)) continue;
      if (record.kind === 'started') {
        if (starts.has(record.recordId)) throw new Error('heartbeat_tool_recovery_duplicate_start');
        starts.set(record.recordId, record);
      } else if (record.kind === 'completed') {
        const start = starts.get(record.recordId), expected = wanted.get(record.recordId);
        if (!start || completed.has(record.recordId) || start.tool !== expected.tool
            || start.source !== 'heartbeat' || start.trustZone !== 'trusted_local'
            || !Array.isArray(start.causalIds) || !start.causalIds.includes(expected.runId)) {
          throw new Error('heartbeat_tool_recovery_source_mismatch');
        }
        const at = Date.parse(record.at);
        if (!Number.isSafeInteger(at) || at < expected.startedAt) throw new Error('heartbeat_tool_recovery_time_invalid');
        completed.set(record.recordId, { at, result: JSON.parse(record.resultText) });
      } else throw new Error('heartbeat_tool_recovery_kind_invalid');
    }
  } finally { fs.closeSync(fd); }
  return completed;
}
module.exports = { readCompletedReceipts };

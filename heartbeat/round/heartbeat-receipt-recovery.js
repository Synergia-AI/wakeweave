// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const toolRecovery = require('./heartbeat-tool-recovery');
const toolEvidenceModule = require('../../tools/heartbeat-tool-evidence');

function recoverHeartbeatReceipts({ store, clock, redactSensitiveText, settleArtifact, settleTool }) {
  const missingByFile = new Map();
  for (const record of store.recoveryReceipts({ started: true })) {
    const p = record.payload;
    if (record.type !== 'heartbeat_tool_receipt' || p.phase !== 'started'
        || store.get(`${p.runId}:tool:${p.receiptId}:completed`)) continue;
    if (!missingByFile.has(p.ledgerFile)) missingByFile.set(p.ledgerFile, new Map());
    missingByFile.get(p.ledgerFile).set(p.receiptId, { runId: p.runId, tool: p.tool, startedAt: record.at });
  }
  for (const [file, wanted] of missingByFile) {
    try {
      const completed = toolRecovery.readCompletedReceipts(file, wanted);
      for (const [receiptId, input] of completed) {
        if (input.at > clock()) throw new Error('heartbeat_tool_recovery_time_in_future');
        const expected = wanted.get(receiptId);
        const evidence = toolEvidenceModule.toolEvidence(expected.tool, input.result);
        store.append('heartbeat_tool_receipt', { runId: expected.runId, receiptId, tool: expected.tool,
          phase: 'completed', ledgerFile: file, ...(evidence ? { evidence } : {}), recoveredFromLedger: true },
          { id: `${expected.runId}:tool:${receiptId}:completed`, at: input.at });
      }
    } catch (error) {
      // A missing/corrupt raw receipt is not permission to rerun a tool. Keep
      // the unknown state and leave a bounded local diagnostic for inspection.
      for (const receiptId of wanted.keys()) {
        const id = `heartbeat:tool-recovery:${receiptId}:error`;
        if (!store.get(id)) store.append('heartbeat_tool_recovery_error', { receiptId,
          code: redactSensitiveText(String(error.code || 'tool_receipt_recovery_failed')),
          message: redactSensitiveText(String(error.message)) }, { id, at: clock() });
      }
    }
  }
  // Recovery consumes only the completed receipt; never rewrite the work or
  // regenerate a model turn to repair a missing local settlement.
  for (const result of store.iterateType('artifact_result')) {
    if (result.payload.effectId) settleArtifact(result.payload.effectId);
  }
  for (const record of store.recoveryReceipts({ started: false })) settleTool(record);
}

module.exports = { recoverHeartbeatReceipts };

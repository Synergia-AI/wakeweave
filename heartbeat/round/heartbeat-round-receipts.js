// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const toolEvidenceModule = require('../../tools/heartbeat-tool-evidence');

function attachRoundReceiptJournal({ step, runtime, store, clock, redactAuthored, redactSensitiveText, settleTool }) {
  let providerResponses = 0;
  let providerTransportCount = 0, contractCandidateCount = 0, firstCandidateText = null;
  // 每一份候选的原文按先后留着：回合出错或让路时，从里面捞出他写给主人的正文照发（salvagePublicText）。
  runtime.contractCandidateTexts = [];
  runtime.recordContractCandidate = candidate => {
    runtime.contractCandidateTexts.push(String(candidate.text || ''));
    // 第一稿不合格时留一份原文，返工稿回来以后拿它把正文换回去（见 keepFirstPublicText）。
    if (candidate.attempt === 0 && !candidate.valid) firstCandidateText = String(candidate.text || '');
    return store.append('heartbeat_contract_candidate', {
      runId: step.runId, ...redactAuthored(candidate),
    }, { id: `${step.runId}:contract-candidate:${++contractCandidateCount}`, at: clock() });
  };
  runtime.recordProviderTransport = event => {
    const attemptId = event.phase === 'start' ? `${step.runId}:provider-transport:${++providerTransportCount}` : event.attemptId;
    store.append('heartbeat_provider_transport', { runId: step.runId, ...redactAuthored(event), attemptId },
      { id: `${attemptId}:${event.phase}`, at: clock() });
    return attemptId;
  };
  runtime.recordProvider = (usage, meta) => {
    const number = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
    store.append('heartbeat_provider_result', { runId: step.runId, purpose: meta.purpose || 'chat',
      usage: { promptTokens: number(usage?.prompt_tokens ?? usage?.input_tokens),
        completionTokens: number(usage?.completion_tokens ?? usage?.output_tokens),
        cachedTokens: number(usage?.prompt_tokens_details?.cached_tokens ?? usage?.cache_read_input_tokens),
        cost: number(usage?.cost) },
      route: { station: redactSensitiveText(String(meta.station || meta.provider || '')) || null,
        stationLabel: redactSensitiveText(String(meta.stationLabel || '')) || null,
        model: redactSensitiveText(String(meta.model || '')) || null },
    }, { id: `${step.runId}:provider-response:${++providerResponses}`, at: clock() });
  };
  runtime.recordToolReceipt = (receiptId, tool, phase, ledgerFile, result = null) => {
    const evidence = phase === 'completed' ? toolEvidenceModule.toolEvidence(tool, result) : null;
    const record = store.append('heartbeat_tool_receipt', {
      runId: step.runId, receiptId, tool, phase, ledgerFile, ...(evidence ? { evidence } : {}),
    }, { id: `${step.runId}:tool:${receiptId}:${phase}`, at: clock() });
    if (evidence?.completed) { runtime.completedToolReceipts.add(receiptId); settleTool(record); }
  };
  return { firstCandidate: () => firstCandidateText };
}

module.exports = { attachRoundReceiptJournal };

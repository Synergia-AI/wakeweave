// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { groupDraft } = require('./group-draft.js');
const { heartbeatRuntime } = require('./heartbeat-context');
const { TG_GROUP_REPLIES_V1, diagnoseResponseContract, responseContractRepairPrompt } = require('./response-contracts.js');

// outputGuard（core/contracts/output-guard.js）：剥渠道包装的规矩归 safety，由入口注入。
async function repairTurnResponseContract(messages, initialCandidate, context, { request, stabilize, log, outputGuard }) {
  initialCandidate = outputGuard.stripWrapper(log, initialCandidate, 'pre-contract');
  const contract = context.responseContract;
  if (!contract) return initialCandidate;
  const encodeGroupControls = (candidate) => {
    if (contract !== TG_GROUP_REPLIES_V1) return candidate;
    const raw = String(candidate.text || '');
    const draft = groupDraft(raw, context.allowedReplyToMessageIds);
    if (draft) {
      const text = JSON.stringify(draft);
      return text === raw ? candidate : { ...candidate, text, changed: true };
    }
    let quoted = false;
    let escaped = false;
    let encoded = '';
    let pieces = [];
    let explicitLineBreak = false;
    for (const char of raw) {
      if (!quoted) {
        encoded += char;
        if (char === '"') { quoted = true; pieces = []; explicitLineBreak = false; }
        continue;
      }
      if (escaped) {
        if (char === 'n' || char === 'r') explicitLineBreak = true;
        pieces.push(char); escaped = false; continue;
      }
      if (char === '\\') { pieces.push(char); escaped = true; continue; }
      if (char === '"') {
        // 同一字符串已用合法转义表达分段时，裸CR/LF是另一种损坏表示，
        // 不再把它显现成词中间的换行。只有裸换行的旧输出仍按原意保留。
        encoded += pieces.map((part) => typeof part === 'string' ? part
          : explicitLineBreak && (part.code === 10 || part.code === 13) ? ''
            : `\\u${part.code.toString(16).padStart(4, '0')}`).join('') + char;
        quoted = false; pieces = []; continue;
      }
      pieces.push(char.charCodeAt(0) < 32 ? { code: char.charCodeAt(0) } : char);
    }
    if (quoted) return candidate; // 不修补未闭合字符串。
    // 仅修字符串控制字符的表示；不猜引号/括号/目标。全契约合法才采用。
    const fixed = encoded !== raw && groupDraft(encoded, context.allowedReplyToMessageIds);
    if (fixed) {
      log('[response-json] encoded_string_controls=1 contract_valid=1');
      return { ...candidate, text: JSON.stringify(fixed), changed: true };
    }
    return candidate;
  };
  initialCandidate = encodeGroupControls(initialCandidate);
  const autonomous = heartbeatRuntime(context);
  const recordCandidate = (candidate, diagnosis, attempt) => autonomous?.recordContractCandidate?.({
    phase: attempt === 0 ? 'initial' : 'repair', attempt, valid: diagnosis.valid, code: diagnosis.code ?? null,
    text: String(candidate.text || ''),
  });
  const initialDiagnosis = diagnoseResponseContract(contract, initialCandidate.text, context);
  recordCandidate(initialCandidate, initialDiagnosis, 0);
  if (initialDiagnosis.valid) {
    log(`[response-contract] ${contract} first_pass=1 repair_attempts=0 success=1`);
    return initialCandidate;
  }
  const initialFailureReason = initialDiagnosis.code;
  let candidate = initialCandidate;
  let lastDiagnosis = initialDiagnosis;
  let wrapperRemovedLines = Number(initialCandidate.providerWrapperRemovedLines || 0);
  for (let attempt = 1; attempt <= 2; attempt++) {
    log(
      `[response-contract] ${contract} 第 ${attempt}/2 次事务内纠正 `
      + `initial_reason=${initialFailureReason}`,
    );
    messages.push({ role: 'assistant', content: candidate.text });
    messages.push({ role: 'user', content: responseContractRepairPrompt(contract, context, lastDiagnosis) });
    const repairCandidate = await request(messages, null, [], {
      ...context,
      usagePurpose: 'contract-repair',
      contractRepairAttempt: attempt,
      contractRepairAvoidRoute: (candidate.outputRoutes || []).at(-1) || null,
    });
    candidate = await stabilize(messages, repairCandidate, {
      ...context,
      usagePurpose: 'contract-repair',
      contractRepairAttempt: attempt,
    });
    candidate = outputGuard.stripWrapper(log, candidate, `contract-repair-${attempt}`);
    wrapperRemovedLines += Number(candidate.providerWrapperRemovedLines || 0);
    candidate.providerWrapperRemovedLines = wrapperRemovedLines;
    candidate = encodeGroupControls(candidate);
    candidate.changed = true;
    const repairDiagnosis = diagnoseResponseContract(contract, candidate.text, context);
    lastDiagnosis = repairDiagnosis;
    recordCandidate(candidate, repairDiagnosis, attempt);
    if (repairDiagnosis.valid) {
      candidate.contractRepairAttempts = attempt;
      candidate.contractInitialFailureReason = initialFailureReason;
      log(
        `[response-contract] ${contract} first_pass=0 repair_attempts=${attempt} success=1 `
        + `initial_reason=${initialFailureReason}`,
      );
      return candidate;
    }
    log(
      `[response-contract] ${contract} repair_attempt=${attempt} `
      + `reason=${repairDiagnosis.code}`,
    );
  }
  log(
    `[response-contract] ${contract} first_pass=0 repair_attempts=2 success=0 `
    + `initial_reason=${initialFailureReason}`,
  );
  const error = new Error(`模型连续未满足 response contract: ${contract}`);
  error.code = 'RESPONSE_CONTRACT_INVALID';
  if (contract === TG_GROUP_REPLIES_V1) error.manualRetryOnly = true;
  throw error;
}

module.exports = { repairTurnResponseContract };

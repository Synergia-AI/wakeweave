// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const { createHash } = require('node:crypto');
const { MAX_STATUS_BATCH_MESSAGES } = require('./status-card-limits');
const { buildStatusProposalMessages } = require('./status-card-proposals');
const { visibleSymptoms } = require('./status-card-windows');
const { adjudicateStatusProposals } = require('./status-card-adjudication');
const { waitForRead } = require('../../../core/transport/worker-stop.js');

// ── 批量摄入（status-worker 进程内跑）：一批 spool 信号行 → 一次模型调用 → 裁决 → 落卡
// generate(messages) → 模型原始文本。自身绝不抛出。
async function ingestOwnerMessages({ store, messages, generate, log = () => {}, sourceMessages = messages, signal }) {
  try {
    signal?.throwIfAborted();
    const list = (messages || []).filter((m) => String(m.text || '').trim());
    if (!list.length) return { status: 'no_signal' };
    if (list.length > MAX_STATUS_BATCH_MESSAGES) {
      let applied = 0; let total = 0;
      for (let i = 0; i < list.length; i += MAX_STATUS_BATCH_MESSAGES) {
        const result = await ingestOwnerMessages({
          store, messages: list.slice(i, i + MAX_STATUS_BATCH_MESSAGES), generate, log, sourceMessages, signal,
        });
        if (result.status === 'error' || result.status === 'cancelled') return result;
        applied += result.applied || 0; total += result.total || 0;
      }
      return { status: 'done', applied, total };
    }
    const nowMs = store.now();
    const proposal = buildStatusProposalMessages(list, {
      currentSymptoms: visibleSymptoms(store.card, nowMs),
    });
    const raw = await waitForRead(signal ? generate(proposal, { signal }) : generate(proposal), signal);
    signal?.throwIfAborted();
    const batch = parseProposalText(typeof raw === 'string' ? raw : String(raw?.choices?.[0]?.message?.content || ''));
    const rawText = list.map((m) => m.text).join('\n');
    const validAts = new Set(list.map((m) => String(m.at)));
    const { batchRejected, verdicts } = adjudicateStatusProposals(batch, rawText, {
      now: nowMs, messageCount: list.length, validAts, sources: sourceMessages || list,
    });
    if (batchRejected) {
      store.rejectLog(batchRejected);
      return { status: 'batch_rejected', reason: batchRejected };
    }
    let applied = 0;
    for (const v of verdicts) {
      if (!v.accepted) { store.rejectLog(v.reason); continue; }
      const origin = v.origin;
      const sourceId = createHash('sha256').update(JSON.stringify([origin.at, origin.chatId ?? null, origin.text])).digest('hex');
      const result = store.applyFact({ ...v.proposal, msgAt: v.saidAt, chatId: origin.chatId ?? null, sourceId });
      if (result.applied) applied += 1;
    }
    return { status: 'done', applied, total: verdicts.length };
  } catch (error) {
    if (signal?.aborted) return { status: 'cancelled' };
    log(`[status-card] 批量摄入失败（不影响对话）：${diagnosticError(error)}`);
    return { status: 'error', error: diagnosticError(error), code: error.code };
  }
}

// 提案响应解析：容忍 markdown 围栏，其余一律交给裁决门拒
function parseProposalText(text) {
  const cleaned = String(text || '').trim()
    .replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(cleaned); } catch (_) { return null; }
}

module.exports = { ingestOwnerMessages, parseProposalText };

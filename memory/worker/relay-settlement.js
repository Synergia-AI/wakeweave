// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { withCardWriterResume } = require('../../core/transport/card-writer-resume.js');
const { createMemoryModelStop } = require('../../core/transport/memory-model-stop.js');
const { relayTicket, replyDigest, selectRelayReply, finishSettlementReply,
  retireRelayRequest, retainSettlementReply } = require('../../providers/helpers/relay-reply-files.js');

// 首次结算加两次强杀恢复。每次都先耐久增次，避免同一坏盘面永久占用 worker。
const MAX_SETTLEMENT_CLAIMS = 3;

function cardWriterPosition(job, progress = job.progress) {
  const stage = progress?.stage ?? (job.type === 'card-maintenance' ? 'cards' : job.type);
  return `${stage}:${progress?.cardSteps ?? 0}`;
}

function markRelayClaim(job, maxAttempts) {
  if (job.relaySettlement || job.attempts !== maxAttempts + 1
      || ['fold-request', 'fold-maintenance'].includes(job.type)) return;
  if (!Object.values(job.cardWriterResume || {}).some(record => relayTicket(record?.state || {}))) return;
  job.relaySettlement = { phase: 'select', position: cardWriterPosition(job), firstAttempt: job.attempts };
}

function attemptBudgetError(maxAttempts) {
  return Object.assign(new Error(`memory worker attempt budget exhausted (${maxAttempts})`),
    { code: 'MEMORY_WORKER_ATTEMPTS_EXHAUSTED' });
}

function selectReplies(job, position, retiredWait, log) {
  const receipts = {};
  const protectedKeys = [];
  const records = { ...job.cardWriterResume };
  const noWriters = ['snapshot', 'enqueue'].includes(job.progress?.stage) || job.type === 'snapshot';
  for (const [key, record] of Object.entries(records)) {
    if (!record?.state?.relayDir) continue;
    if (noWriters || (record.position !== undefined && record.position !== position)) {
      log(`[memory-worker] 作废写手票据 job=${job.jobId} 原阶段=${record.position ?? '未知'} 当前阶段=${position}`);
      continue;
    }
    const { state, receipt, protect } = selectRelayReply(record.state, { retiredWait, log });
    if (protect) protectedKeys.push(key);
    if (!receipt) continue;
    records[key] = { ...record, state };
    receipts[key] = receipt;
  }
  return { records, receipts, protectedKeys };
}

function retireOtherRequests(job, log, used = []) {
  const { receipts, protectedKeys, preserveRequests } = job.relaySettlement;
  if (preserveRequests) return;
  for (const [key, record] of Object.entries(job.cardWriterResume || {})) {
    if (!record?.state?.relayDir || used.includes(key) || protectedKeys?.includes(key)
        || receipts?.[key]?.protect) continue;
    retireRelayRequest(record.state, log);
  }
}

function finishCommitted(job, queue, log) {
  const { receipts, used, result } = job.relaySettlement;
  // 已提交时只做收尾。即使反复在收尾被杀，下一阶段仍可推进，剩余原件留给 runner。
  if (!job.relaySettlement.preserveRequests
      && job.attempts - job.relaySettlement.committedAttempt < MAX_SETTLEMENT_CLAIMS) {
    for (const key of used) finishSettlementReply(job.cardWriterResume[key].state, receipts[key], log);
    retireOtherRequests(job, log, used);
  }
  const completed = { ...job, relaySettlement: undefined, cardWriterResume: undefined };
  if (result?.status === 'stage-pending') {
    queue.yield(completed, result.availableAt);
    log(`[memory-worker] 接续 job=${job.jobId} stage=${job.progress?.stage || 'unknown'}`);
    return;
  }
  queue.complete(completed, result);
  log(`[memory-worker] 完成 job=${job.jobId} type=${job.type}`);
}

function deferRelayJob(job, queue, log, error) {
  const failures = (job.relaySettlement.ioFailures || 0) + 1;
  const delay = Math.min(30_000, 1000 * 2 ** Math.min(5, failures - 1));
  const updated = { ...job, relaySettlement: { ...job.relaySettlement, ioFailures: failures, preserveRequests: true } };
  const diagnostic = `${diagnosticError(error)}`;
  try {
    queue.releaseRelaySettlement(updated, { error, availableAt: Date.now() + delay });
    log(`[memory-worker] 文件中继结算暂缓 job=${job.jobId}：${diagnostic}；${delay} 毫秒后重领`);
  } catch (releaseError) {
    const restore = releaseError.restoreError;
    log(`[memory-worker] 文件中继结算归还未确认 job=${job.jobId}：${diagnostic}；轮候归还错误 ${diagnosticError(releaseError)}`
      + (restore ? `；原租约恢复错误 ${restore.code || restore.name}` : ''));
    throw releaseError;
  }
}

async function settleRelayJob(job, { queue, engine, maxAttempts, retiredWait, log, signal }) {
  const exhausted = attemptBudgetError(maxAttempts);
  const settlement = job.relaySettlement;
  const used = new Set();
  const limitError = new Error(`文件中继本地结算已领取 ${MAX_SETTLEMENT_CLAIMS} 次，中止后保留请求、回包和检查点`);
  const checkBudget = () => {
    if (job.attempts - settlement.firstAttempt >= MAX_SETTLEMENT_CLAIMS) throw limitError;
  };
  let ioError;
  const ensureActive = () => {
    signal?.throwIfAborted();
    if (ioError) throw ioError;
  };
  const io = operation => {
    ensureActive();
    try { return operation(); }
    catch (error) {
      if (typeof error?.code === 'string') ioError = error;
      throw error;
    }
  };
  const finish = () => io(() => finishCommitted(job, queue, log));
  let progress = job.progress;
  try {
    if (settlement.phase === 'committed') return finish();
    if (!settlement.target) checkBudget();
    if (settlement.position !== cardWriterPosition(job)) throw exhausted;
    if (settlement.phase === 'select') {
      const { records, ...selection } = io(() => selectReplies(job, settlement.position, retiredWait, log));
      job.cardWriterResume = records;
      Object.assign(settlement, selection);
      if (!Object.keys(settlement.receipts).length) throw exhausted;
      settlement.phase = 'selected';
      io(() => queue.persistRelaySettlement(job));
    }

    // 作用域记录返回值时会替换票据。耐久记录单独保留原始字节，直到业务阶段提交。
    const records = Object.fromEntries(Object.entries(job.cardWriterResume).filter(([, record]) =>
      record?.position === undefined || record.position === settlement.position));
    const requireMatch = () => {
      ensureActive();
      if (!used.size) { checkBudget(); throw exhausted; }
    };
    const verifyReceipt = key => {
      const receipt = settlement.receipts[key];
      const state = records[key]?.state;
      if (!receipt) throw exhausted;
      if (receipt.id !== state?.id || typeof state.reply !== 'string' || replyDigest(state.reply) !== receipt.digest) {
        throw new Error(`文件中继 ${receipt.id} 的耐久结算摘要不匹配；保留原件`);
      }
      used.add(key);
    };
    const admit = key => { ensureActive(); checkBudget(); verifyReceipt(key); };
    const effect = {
      io,
      target: settlement.target,
      bind(target) {
        requireMatch();
        settlement.target = { ...target, nextWakeAt: effect.wakeTime?.() ?? null,
          replies: [...used].map(key => ({ key, digest: settlement.receipts[key].digest })) };
        io(() => queue.persistRelaySettlement(job));
      },
      confirm(target) {
        for (const { key, digest } of target.replies) {
          if (settlement.receipts[key]?.digest !== digest) throw exhausted;
          verifyReceipt(key);
        }
        requireMatch();
      },
    };
    const processJob = () => engine.processMemoryWorkerJob(job, {
      checkpoint: updated => { requireMatch(); progress = updated; },
      enqueue: input => { requireMatch(); return queue.enqueue(input); },
    });

    log(`[memory-worker] 开始 job=${job.jobId} type=${job.type} attempt=${job.attempts} pid=${process.pid}`);
    const guard = createMemoryModelStop({ beforeIO: () => { throw exhausted; } });
    // selected 已耐久保存原回包。此处沿用写手补写失败后保全原件、继续业务的合同。
    const result = await guard.run(() => withCardWriterResume(records,
      () => queue.persistCardWriterResume(job, job.cardWriterResume), processJob,
      { position: settlement.position, admit, settlements: settlement.receipts, settlementEffect: effect }));
    requireMatch();
    const committed = { ...job, relaySettlement: { ...settlement, phase: 'committed', used: [...used], result,
      committedAttempt: job.attempts } };
    io(() => queue.checkpoint(committed, progress, true));
    Object.assign(job, committed);
    finish();
  } catch (error) {
    if (signal?.aborted) return;
    if (ioError) return deferRelayJob(job, queue, log, ioError);
    if (job.relaySettlement.phase === 'committed') throw error;
    if (error === exhausted && !used.size) retireOtherRequests(job, log);
    else {
      for (const record of Object.values(job.cardWriterResume || {})) {
        if (record?.state?.relayDir) retainSettlementReply(record.state, log);
      }
    }
    queue.fail(job, error);
    const prefix = error === exhausted ? '终止' : '失败';
    log(`[memory-worker] ${prefix} job=${job.jobId}: ${diagnosticError(error)}`);
  }
}

module.exports = { cardWriterPosition, markRelayClaim, attemptBudgetError, settleRelayJob };

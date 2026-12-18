// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { nextDayBoundaryAt } = require('../../core/history/memory-time.js');

// One durable boundary per poll. The provider call itself is never cancelled.
// 上一行说明通常调度。进程停止时，worker 可在模型 I/O 边界归还租约。
async function processMemoryStage({ job, backend, checkpoint, enqueue }) {
  // 事件卡是独立任务，不能拖住折叠或抢在折叠前运行，
  // card-maintenance job（队列最低优先级），折叠提交后立刻写快照，卡片成败都不再挡记忆。
  const p = job.progress || (job.type === 'card-maintenance'
    ? { stage: 'cards', cardSteps: 0, cardResults: [] }
    : { stage: job.type === 'semantic-continuation' ? 'verify-rest' : 'fold' });
  const writeSnapshotNow = () => {
    try { return backend.writeMemoryContextSnapshot(); } catch (error) {
      return { status: 'failed', error: diagnosticError(error) };
    }
  };
  const pending = (progress, availableAt = Date.now()) => {
    checkpoint(progress);
    return { status: 'stage-pending', availableAt };
  };
  const continuation = (semantic) => {
    if (!semantic?.pendingCount) return null;
    return enqueue({ type: 'semantic-continuation',
      idempotencyKey: `${job.jobId}:semantic-continuation`,
      payload: { packetIds: p.enqueued.packetIds },
    });
  };
  if (p.stage === 'fold') {
    let folded;
    if (job.type === 'fold-maintenance') folded = { status: 'already-folded', rounds: job.rounds || [] };
    else if (backend.hasMemoryFoldCommit(job.idempotencyKey)) {
      folded = { status: 'recovered', rounds: backend.recoverMemoryFoldRounds(job.idempotencyKey) };
    } else {
      folded = await backend.runMemoryFoldOnce(job.idempotencyKey);
      if (['failed', 'backoff'].includes(folded?.status)) {
        const error = new Error(`fold ${folded.status}，保留原文等待 worker 重试`);
        error.retryAt = Number(folded.nextRetryAt) || undefined;
        throw error;
      }
    }
    const rounds = folded?.rounds || [];
    // 这批轮次已经离开活跃上下文，摘要必须马上进快照，不能等核验和卡片。
    const snapshotAfterFold = rounds.length ? writeSnapshotNow() : null;
    return pending({ stage: rounds.length ? 'enqueue' : 'snapshot', rounds,
      fold: { status: folded?.status || 'unknown', rounds: rounds.length },
      snapshotAfterFold, cardSteps: 0, cardResults: [] });
  }
  if (p.stage === 'enqueue') {
    const enqueued = backend.enqueueFoldedRounds(p.rounds);
    return pending({ ...p, enqueued, stage: enqueued.packetIds?.length ? 'verify' : 'snapshot',
      semantic: enqueued.packetIds?.length ? { status: 'pending', pendingCount: enqueued.packetIds.length,
        verifiedCount: 0, totalCount: enqueued.packetIds.length } : { status: 'disabled' },
      verifyDeadline: Date.now() + backend.history.foldVerifyBudgetMs });
  }
  if (p.stage === 'verify' || p.stage === 'verify-rest') {
    if (p.stage === 'verify' && Date.now() >= p.verifyDeadline) {
      const child = continuation(p.semantic);
      return pending({ ...p, stage: 'snapshot', continuation: child,
        semantic: { ...p.semantic, status: 'budget-exceeded' } });
    }
    const semantic = await backend.maintainSemanticPackets(
      p.stage === 'verify-rest' ? job.payload.packetIds : p.enqueued.packetIds,
    );
    if (p.stage === 'verify-rest') {
      if (semantic.pendingCount) return pending({ ...p, semantic }, semantic.nextRetryAt || Date.now());
      return { semantic, snapshot: backend.writeMemoryContextSnapshot() };
    }
    if (semantic.pendingCount && !semantic.nextRetryAt) return pending({ ...p, semantic });
    const child = continuation(semantic);
    return pending({ ...p, semantic, stage: 'snapshot', continuation: child });
  }
  if (p.stage === 'cards') {
    const result = await backend.maintainMemoryCards({ maxEvents: 1 });
    // Event plan/card commits are their own boundaries, not 16-card budget slots.
    if (result.status === 'event-progress') return pending({ ...p, lastEvent: result.periodKey });
    const cardSteps = p.cardSteps + 1;
    const card = result.card;
    const cardResults = [...p.cardResults, { status: result.status, cardType: card?.cardType || result.cardType,
      periodKey: card?.period?.key || result.periodKey, cardId: card?.id || null }];
    // 只认最后一次维护给的醒来时刻：之前暂缓的卡可能已经在这一轮里写完了。
    const nextWakeAt = Number.isFinite(result.nextWakeAt) ? result.nextWakeAt : null;
    return pending({ ...p, cardSteps, cardResults, nextWakeAt,
      stage: result.status === 'generated' && !result.recoveredRelay && cardSteps < 16 ? 'cards' : 'snapshot' });
  }
  if (p.stage === 'snapshot') {
    // 折叠任务到这里就结束；卡片另起一个最低优先级的任务，排在之后所有折叠后面。
    // 过期的折叠请求（rounds=0，24 小时里 107 条有 79 条）原来也各派一条卡片任务，
    // 每条十来分钟，pending 堆到 72 条、worker 一天空转两小时。现在没折出轮次就不派；
    // 去重键按十分钟一桶，同一桶里不管几次折叠只排一条。
    const cardJob = job.type === 'card-maintenance' || !(Number(p.fold?.rounds) > 0) ? null
      : enqueue({ type: 'card-maintenance',
        idempotencyKey: `card-maintenance:${Math.floor(Date.now() / 600_000)}` });
    // 有日卡因「场景太近」暂缓时，排一个到点才能领取的卡片任务。去重键带醒来时刻，
    // 同一时刻不管多少个卡片任务算出来都只排一个；它在持久队列里，worker 重启后照样会醒。
    let wakeJob = null;
    if (job.type === 'card-maintenance' && Number.isFinite(p.nextWakeAt)) {
      const availableAt = Math.max(p.nextWakeAt, Date.now() + 30_000);
      wakeJob = enqueue({ type: 'card-maintenance', availableAt,
        idempotencyKey: `card-wake:${new Date(p.nextWakeAt).toISOString()}` });
      wakeJob = { ...wakeJob, availableAt: new Date(availableAt).toISOString() };
    }
    // 换日需要独立唤醒记忆快照编译，否则在下一次折叠前，相对日期仍旧，且新生成的日卡不能及时替换原料。
    // 每个卡片任务收尾都给下一个换日过一分钟排一个卡片任务：到点结算昨天的日卡，写完再出快照。
    let rolloverJob = null;
    if (job.type === 'card-maintenance') {
      const rolloverAt = nextDayBoundaryAt(Date.now(), backend.history?.memoryPolicy || {}) + 60_000;
      rolloverJob = enqueue({ type: 'card-maintenance', availableAt: rolloverAt,
        idempotencyKey: `card-rollover:${new Date(rolloverAt).toISOString()}` });
      rolloverJob = { ...rolloverJob, availableAt: new Date(rolloverAt).toISOString() };
    }
    return { fold: p.fold, organized: { enqueued: p.enqueued, semantic: p.semantic,
      cardResults: p.cardResults, continuation: p.continuation || null, cardJob, wakeJob, rolloverJob },
      snapshot: backend.writeMemoryContextSnapshot() };
  }
  throw new Error(`未知 memory stage: ${p.stage}`);
}

module.exports = { processMemoryStage };

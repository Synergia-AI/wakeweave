// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { MemoryWorkerQueue } = require('./memory-worker-queue.js');

function summarizeMemoryMaintenanceResult(result) {
  const card = result?.card || null;
  return {
    status: String(result?.status || 'unknown'),
    cardType: result?.cardType || card?.cardType || null,
    periodKey: result?.periodKey || card?.period?.key || null,
    cardId: card?.id || null,
    version: card?.version ?? null,
    packetId: result?.packetId || null,
    pipelineStatus: result?.pipelineStatus || null,
    projectionIds: Array.isArray(result?.projections)
      ? result.projections.map((projection) => projection.projectionId).filter(Boolean)
      : [],
  };
}

async function runMemoryMaintenance(runOne, maxSteps = 1) {
  if (typeof runOne !== 'function') throw new Error('memory maintenance 缺少 runOne');
  const limit = Math.min(16, Math.max(1, Math.trunc(Number(maxSteps) || 1)));
  const results = [];
  for (let index = 0; index < limit; index++) {
    const result = await runOne();
    results.push(summarizeMemoryMaintenanceResult(result));
    // generated 代表确实向前推进了一张；其他状态要么已经空闲，要么需要等待
    // 新来源、重试时间或人工处理。此处停止，避免无进展热循环。
    if (result?.status !== 'generated') break;
  }
  return {
    steps: results.length,
    maxSteps: limit,
    complete: results.at(-1)?.status === 'idle',
    results,
  };
}

function createMemoryRuntime({ config, historyFile, mode }) {
  const queueDir = path.resolve(config.memoryWorkerQueueDir || `${historyFile}.memory-worker`);
  const contextSnapshotFile = path.resolve(config.memoryContextSnapshotFile || path.join(queueDir, 'context-snapshot.json'));
  const lookupResultDir = path.join(queueDir, 'lookup-results');
  const jobs = mode === 'openrouter' ? new MemoryWorkerQueue({ directory: queueDir }) : null;
  return { jobs, contextSnapshotFile, lookupResultDir };
}

function inspectMemoryFolding(backend, memoryJobs, log) {
  let folding = Boolean(backend.history?._backgroundFold || backend.history?._foldRequested);
  // Folding runs in the existing worker, outside modelQueue. Read its durable
  // pending/running jobs, not PID liveness or a second queue's guess.
  if (memoryJobs && !folding) {
    for (const directory of [memoryJobs.pendingDir, memoryJobs.runningDir]) {
      try {
        folding = fs.readdirSync(directory).filter(name => name.endsWith('.json')).some(name => {
          const job = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
          return ['fold-request', 'fold-maintenance'].includes(job.type);
        });
      } catch (error) {
        if (error.code !== 'ENOENT') { folding = true; log('[heartbeat] 无法核对fold任务，仅记录后台状态，不阻挡心跳'); }
      }
      if (folding) break;
    }
  }
  return folding;
}

function createMemoryCommands({ backend, mode, memoryRuntimeRole, memoryJobs, authorizeManagement }) {
  return {
    // 运维补卡不伪造用户 turn，也不占聊天 modelQueue；owner 命令只写 durable job，
    // 真正的模型调用由独立 memory worker 串行完成。
    maintainMemoryCards: (maxSteps, requestContext) => {
      authorizeManagement(requestContext);
      if (!memoryJobs) throw new Error(`backendMode=${mode} 不支持分层记忆维护`);
      return memoryJobs.enqueue({ type: 'manual-maintenance', payload: { cards: true, maxSteps } });
    },
    // 历史 semantic rebuild 是显式、有界、owner-only 的独立 worker job；它不制造
    // ask/turn，也不在聊天 PID 内扫描或调用 provider。
    maintainSemanticMemory: (maxSteps, requestContext) => {
      authorizeManagement(requestContext);
      if (!memoryJobs) throw new Error(`backendMode=${mode} 不支持可核验记忆维护`);
      return memoryJobs.enqueue({ type: 'manual-maintenance', payload: { semantic: true, maxSteps } });
    },
    // 历史 canonical partial 可能早于自动复核状态机：它的 durable inbox 已经是
    // completed，后台 worker 不会自行重新打开。这里只允许 owner/terminal 按明确
    // packetId 把一包改成 partial_review_pending；不制造 ask turn，也不在这个调用
    // 内触发 provider。实际 drain 仍走 maintainSemanticMemory 的独立运维入口。
    queueSemanticPartialReview: (packetId, requestContext) => {
      authorizeManagement(requestContext);
      if (!memoryJobs) throw new Error(`backendMode=${mode} 不支持历史 partial 复核排队`);
      return memoryJobs.enqueue({ type: 'partial-review', payload: { packetId } });
    },
    invalidateMemoryCards: (targets, reason, requestContext) => {
      authorizeManagement(requestContext);
      if (!memoryJobs) throw new Error(`backendMode=${mode} 不支持记忆卡重建标记`);
      return memoryJobs.enqueue({ type: 'invalidate-cards', payload: { targets, reason } });
    },
    processMemoryWorkerJob: async (job, controls = {}) => {
      if (memoryRuntimeRole !== 'worker') throw new Error('memory job 只能在独立 worker runtime 执行');
      if (controls.checkpoint && ['fold-request', 'fold-maintenance', 'semantic-continuation', 'card-maintenance'].includes(job.type)) {
        return require('./memory-worker-stages.js').processMemoryStage({ job, backend, ...controls });
      }
      if (job.type === 'fold-request') {
        if (backend.hasMemoryFoldCommit(job.idempotencyKey)) {
          const rounds = backend.recoverMemoryFoldRounds(job.idempotencyKey);
          const recovered = await backend.organizeFoldedRounds(rounds);
          return { recoveredAfterFoldCommit: true, rounds: rounds.length,
            organized: recovered, snapshot: backend.writeMemoryContextSnapshot() };
        }
        const folded = await backend.runMemoryFoldOnce(job.idempotencyKey);
        if (['failed', 'backoff'].includes(folded?.status)) {
          const error = new Error(`fold ${folded.status}，保留原文等待 worker 重试`);
          error.retryAt = Number(folded.nextRetryAt || 0) || undefined;
          throw error;
        }
        const organized = ['folded', 'mechanical'].includes(folded?.status)
          ? await backend.organizeFoldedRounds(folded.rounds || job.rounds || [])
          : null;
        return {
          fold: { status: folded?.status || 'unknown', rounds: folded?.rounds?.length || 0 },
          organized,
          snapshot: backend.writeMemoryContextSnapshot(),
        };
      }
      if (job.type === 'fold-maintenance') return backend.organizeFoldedRounds(job.rounds || []);
      if (job.type === 'lookup-verified') return backend.processVerifiedLookup(job.payload || {});
      if (job.type === 'partial-review') {
        const queued = backend.queueSemanticPartialReview(job.payload?.packetId);
        const maintained = await runMemoryMaintenance(() => backend.maintainSemanticMemory(), 16);
        return { queued, maintained, snapshot: backend.writeMemoryContextSnapshot() };
      }
      if (job.type === 'invalidate-cards') {
        const invalidated = backend.invalidateMemoryCards(job.payload?.targets, job.payload?.reason);
        const maintained = await runMemoryMaintenance(() => backend.maintainMemoryCards(), 16);
        return { invalidated, maintained, snapshot: backend.writeMemoryContextSnapshot() };
      }
      if (job.type === 'manual-maintenance') {
        const limit = Math.min(16, Math.max(1, Number(job.payload?.maxSteps) || 1));
        const semantic = job.payload?.semantic
          ? await runMemoryMaintenance(() => backend.maintainSemanticMemory(), limit)
          : null;
        const cards = job.payload?.cards
          ? await runMemoryMaintenance(() => backend.maintainMemoryCards(), limit)
          : null;
        return { semantic, cards, snapshot: backend.writeMemoryContextSnapshot() };
      }
      if (job.type === 'snapshot') return backend.writeMemoryContextSnapshot();
      throw new Error(`未知 memory worker job: ${job.type}`);
    },
  };
}

module.exports = { createMemoryRuntime, inspectMemoryFolding, createMemoryCommands,
  runMemoryMaintenance, summarizeMemoryMaintenanceResult };

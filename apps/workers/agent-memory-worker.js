#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');

require('../shared/install-agent-deploy-profile.js');
require('../shared/install-agent-persona-pack.js');

const fs = require('node:fs');
const path = require('node:path');
const { createEngineCore } = require('../engine/engine-core.js');
const { MemoryWorkerQueue } = require('../../memory/worker/memory-worker-queue.js');
const { cardWriterPosition, markRelayClaim, attemptBudgetError, settleRelayJob } = require('../../memory/worker/relay-settlement.js');
const { acquireInstanceLock } = require('../../core/durable/instance-lock.js');
const { deployRoot } = require('../../core/config/deploy-root.js');
const { createMemoryModelStop } = require('../../core/transport/memory-model-stop.js');
const { withCardWriterResume, clearCardWriterResume, recoverCardWriterResume } = require('../../core/transport/card-writer-resume.js');
const { WORKER_STOP_LIMIT_MS, waitForWorkerStop } = require('../../core/transport/worker-stop.js');
const { relayOwnerFor, recoverRelayTemporaries } = require('../../providers/helpers/relay-request-files.js');

function readEnvFiles(rootDir) {
  const env = {};
  for (const name of ['.env', '.env.openrouter']) {
    try {
      for (const line of fs.readFileSync(path.join(rootDir, name), 'utf8').split('\n')) {
        const match = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
        if (match) env[match[1]] = match[2];
      }
    } catch (_) {}
  }
  return env;
}

function acquireWorkerLock(lockFile) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(lockFile), 0o700);
  const lock = acquireInstanceLock(lockFile);
  return () => lock.release();
}

function retireUnusedRelays(records, log) {
  for (const record of Object.values(records)) {
    if (record?.state?.relayDir) {
      require('../../providers/helpers/sol-card-client.js').retireRelayRequest(record.state, log);
    }
  }
}

function discardStaleWriters(job, records, position, log) {
  const noWriters = ['snapshot', 'enqueue'].includes(job.progress?.stage) || job.type === 'snapshot';
  for (const [key, record] of Object.entries(records)) {
    if (!noWriters && (record?.position === undefined || record.position === position)) continue;
    log(`[memory-worker] 作废写手票据 job=${job.jobId} 原阶段=${record?.position ?? '未知'} 当前阶段=${position}`);
    retireUnusedRelays([record], log);
    delete records[key];
  }
}

function createMemoryWorker({ queue, engine, pollMs = 2000, maxAttempts = 5, log = console.log } = {}) {
  const relayOwner = queue.directory ? relayOwnerFor(queue.directory) : undefined;
  const registerRelayDirectory = directory => queue.registerCardWriterRelay?.(directory);
  let closed = false;
  let started = false;
  let timer = null;
  let running = false;
  let idle = true;
  let stopWatching;
  let active;
  let stoppedJob;
  let closing;

  async function tick() {
    if (closed || running) return;
    if (started && !stopWatching) stopWatching = queue.watchPending?.(wake);
    const job = queue.claimNext(claimed => markRelayClaim(claimed, maxAttempts));
    idle = !job;
    if (!job) return;
    const retiredWait = job.relayWait === true;
    delete job.relayWait;
    running = true;
    const { promise: finished, resolve: finishJob } = Promise.withResolvers();
    const foldCommitted = Boolean(job.progress?.stage && job.progress.stage !== 'fold');
    const keepAlive = ['fold-request', 'fold-maintenance'].includes(job.type) && !foldCommitted;
    const overBudget = job.attempts > maxAttempts && !keepAlive;
    const cardWriterResume = job.cardWriterResume || {};
    let recoveringCardWriters = Boolean(job.cardWriterResume);
    try {
      if (job.relaySettlement) {
        const settlementStop = new AbortController();
        active = { job, finished, settlementStop };
        return await settleRelayJob(job, { queue, engine, maxAttempts, retiredWait, log, signal: settlementStop.signal });
      }
      const position = cardWriterPosition(job);
      if (job.cardWriterResume) discardStaleWriters(job, cardWriterResume, position, log);
      if (overBudget) {
        const budgetError = attemptBudgetError(maxAttempts);
        retireUnusedRelays(cardWriterResume, log);
        queue.fail(job, budgetError);
        log(`[memory-worker] 终止 job=${job.jobId}: ${diagnosticError(budgetError)}`);
        return;
      }
      // 旧票据没有阶段标记。卡片步骤推进后，只在实际调用匹配完整输入时续接。
      const prepareOnMatch = job.progress?.stage === 'cards' && job.progress.cardSteps > 0;
      const prepare = state => require('../../providers/helpers/sol-card-client.js').recoverRelayRequest(state, { retiredWait, log });
      log(`[memory-worker] 开始 job=${job.jobId} type=${job.type} attempt=${job.attempts} pid=${process.pid}`);
      const modelStop = createMemoryModelStop();
      active = { job, modelStop, cardWriterResume, finished };
      const persist = () => queue.persistCardWriterResume(job, cardWriterResume);
      const processJob = () => engine.processMemoryWorkerJob(job, {
        checkpoint: (progress) => {
          if (progress.stage !== job.progress?.stage || progress.cardSteps !== job.progress?.cardSteps) {
            retireUnusedRelays(cardWriterResume, log);
            clearCardWriterResume(cardWriterPosition(job, progress));
            delete job.cardWriterResume;
          }
          queue.checkpoint(job, progress);
        },
        enqueue: (input) => {
          return queue.enqueue(input);
        },
      });
      const result = await modelStop.run(async () => {
        if (job.cardWriterResume) {
          await recoverCardWriterResume(cardWriterResume, (state, record) =>
            prepareOnMatch && record.position === undefined ? state : prepare(state));
        }
        recoveringCardWriters = false;
        return withCardWriterResume(cardWriterResume, persist, processJob, {
          relayOwner, registerRelayDirectory, position,
          prepare: prepareOnMatch ? prepare : undefined,
        });
      });
      retireUnusedRelays(cardWriterResume, log);
      delete job.cardWriterResume;
      if (result?.status === 'stage-pending') {
        queue.yield(job, result.availableAt);
        log(`[memory-worker] 接续 job=${job.jobId} stage=${job.progress?.stage || 'unknown'}`);
        return;
      }
      queue.complete(job, result);
      log(`[memory-worker] 完成 job=${job.jobId} type=${job.type}`);
    } catch (error) {
      if (job.relaySettlement) throw error;
      if (!recoveringCardWriters) {
        retireUnusedRelays(cardWriterResume, log);
        delete job.cardWriterResume;
      }
      // 折叠任务进了 failed 目录以后，同一个 key 再投都被当重复挡掉，活跃窗口只涨不折。
      // 折叠是记忆的命根子，次数用完也不判死：每 30 分钟再试一次，直到折成为止。
      const deterministicAfterFold = Boolean(job.progress?.stage && job.progress.stage !== 'fold')
        && (error?.nonRetryable === true || ['EACCES', 'EPERM', 'EROFS'].includes(error?.code));
      if (error?.code === 'HELPER_QUOTA_WAIT') queue.retry(job, error);
      else if (deterministicAfterFold) queue.fail(job, error);
      else if (job.attempts >= maxAttempts && keepAlive) {
        queue.retry({ ...job, attempts: maxAttempts - 1 },
          Object.assign(error, { retryAt: Date.now() + 30 * 60 * 1000 }));
      } else if (job.attempts >= maxAttempts) queue.fail(job, error);
      else queue.retry(job, error);
      log(`[memory-worker] 失败 job=${job.jobId} attempt=${job.attempts}: ${diagnosticError(error)}`);
    } finally {
      active = null;
      running = false;
      finishJob();
    }
  }

  function schedule(delay = pollMs) {
    if (closed) return;
    timer = setTimeout(async () => {
      timer = null;
      try {
        await tick();
      } catch (error) {
        // claim/解析队列本身的故障发生在具体 job 的 try/catch 之外。
        // 记录后继续轮询，不能让一次坏文件静默杀死整个 worker 调度循环。
        log(`[memory-worker] 调度轮询失败：${diagnosticError(error)}`);
      } finally {
        schedule();
      }
    }, delay);
  }

  function wake() {
    if (closed || !idle || !timer) return;
    clearTimeout(timer);
    schedule(0);
  }

  return {
    tick,
    start() {
      if (closed || started) return;
      started = true;
      schedule();
    },
    close() {
      if (closing) return closing;
      closed = true;
      stopWatching?.();
      if (timer) clearTimeout(timer);
      const jobAtStop = active;
      const finish = async () => {
        const maintenance = (async () => engine.beginMaintenance?.({ deadline }))();
        const paused = jobAtStop?.modelStop?.stop().then(() => {
          stoppedJob = jobAtStop.job;
          queue.releaseInterrupted(stoppedJob, jobAtStop.cardWriterResume);
          log(`[memory-worker] 放弃在途模型并归还 job=${stoppedJob.jobId}｜检查点 ${stoppedJob.progress?.stage || '任务起点'}`);
        });
        const drained = paused ? Promise.race([jobAtStop.finished, paused]) : jobAtStop?.finished;
        for (const result of await Promise.allSettled([drained, maintenance])) {
          if (jobAtStop?.settlementStop?.signal.aborted) return;
          if (result.status === 'rejected') {
            await engine.close?.();
            throw result.reason;
          }
        }
        if (!stoppedJob && engine.drainClose) await engine.drainClose();
        else await engine.close?.();
      };
      const stop = Promise.withResolvers();
      const deadline = performance.now() + WORKER_STOP_LIMIT_MS;
      closing = waitForWorkerStop(stop.promise, () => {
        if (!jobAtStop?.settlementStop || active !== jobAtStop) return false;
        jobAtStop.settlementStop.abort();
        queue.releaseRelaySettlement(jobAtStop.job, { availableAt: Date.now() });
        log(`[memory-worker] 放弃在途结算并归还 job=${jobAtStop.job.jobId}`);
        Promise.resolve(engine.close?.()).catch(error => {
          log(`[memory-worker] 退出收尾失败：${diagnosticError(error)}`);
        });
        return true;
      });
      stop.resolve(finish());
      return closing;
    },
  };
}

module.exports = { acquireWorkerLock, createMemoryWorker, readEnvFiles };

function startMemoryWorker() {
  require('../shared/log-stamp.js').installLogTimestamps();
  process.umask(0o077);
  const rootDir = deployRoot();
  const config = require('../../core/config/deployment-json.cjs').readDeploymentJson(path.join(rootDir, 'config.json'));
  const env = readEnvFiles(rootDir);
  const historyFile = path.join(rootDir, runtimeName('conversationHistoryFile'));
  const queueDir = path.resolve(
    config.memoryWorkerQueueDir || `${historyFile}.memory-worker`,
  );
  const snapshotFile = path.resolve(
    config.memoryContextSnapshotFile || path.join(queueDir, 'context-snapshot.json'),
  );
  const releaseLock = acquireWorkerLock(path.join(queueDir, 'worker.lock'));
  const queue = new MemoryWorkerQueue({ directory: queueDir });
  const recovered = queue.recoverAllRunning();
  if (recovered) console.log(`[memory-worker] 独占锁接管后恢复 ${recovered} 个未完成 job`);
  try {
    recoverRelayTemporaries({
      relayDirs: queue.registeredCardWriterRelays(),
      leaseDirs: [queue.pendingDir, queue.runningDir, queue.failedDir],
      failedDir: queue.failedDir,
      relayOwner: relayOwnerFor(queue.directory),
    });
  } catch (error) {
    console.error(`[memory-worker] 文件中继临时票据对账未完成：${error.code || error.name}`);
  }
  // 启动时不重排旧折叠累积的未验项目，避免抢占当前折叠和写卡。关闭开关可恢复补验。
  const continuations = config.semanticResumeIncompleteVerifications === false ? 0 : queue.resumeIncompleteVerifications();
  if (continuations) console.log(`[memory-worker] 接续 ${continuations} 批已折叠但未验完的精确 packet 列表`);
  const engine = createEngineCore({
    config,
    env,
    workdir: rootDir,
    memoryRuntimeRole: 'worker',
    log: console.log,
  });
  // 快照被人工清理或损坏后，下一次 worker 启动必须能重新生成；不能让历史 done
  // 记录永久压住 bootstrap。因此这里只在文件缺失时投递一个新的普通 snapshot job。
  if (!fs.existsSync(snapshotFile)) queue.enqueue({ type: 'snapshot' });
  const worker = createMemoryWorker({ queue, engine, log: console.log });
  worker.start();
  console.log(`[memory-worker] 已启动 pid=${process.pid} queue=${queueDir}`);
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    let exitCode = 1;
    try {
      if (await worker.close()) exitCode = 0;
      else console.log('[memory-worker] 退出收尾超时，剩余租约由下次启动恢复');
    } catch (error) {
      console.log(`[memory-worker] 退出收尾失败：${diagnosticError(error)}`);
    } finally {
      releaseLock();
    }
    process.exit(exitCode);
  };
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, shutdown);
  process.on('exit', releaseLock);
}
module.exports.startMemoryWorker = startMemoryWorker;

if (require.main === module) startMemoryWorker();

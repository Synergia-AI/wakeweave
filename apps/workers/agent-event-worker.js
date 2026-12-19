#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');

// 事件卡单独起进程，避免它的模型等待、积压或额度耗尽拖慢折叠及各期记忆卡。
//
// 这是只做事件卡的独立进程（systemd: 事件服务-worker）：
// - 不领 memory worker 的任何任务，不碰折叠、日卡、周卡、月卡、核验、快照；
// - 对话历史只读（不加载 ConversationHistory 引擎，不写历史、不写 checkpoint）；
// - 按 config.foldModelChain 的顺序从 background-stations.js 取模型档位。
//   不碰共享的 helper-quota 记账：某档没额度只在本进程里关 12 小时。
// 事件卡写好后，卡片那一侧在编译上下文时把编号挂到日卡末尾的「当天事件卡目录」。

require('../shared/install-agent-deploy-profile.js');
require('../shared/install-agent-persona-pack.js');

const fs = require('node:fs');
const path = require('node:path');
const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');
const { MemoryCardManager } = require('../../memory/cards/period/memory-card-manager.js');
const { normalizeMemoryPolicy } = require('../../core/config/memory-policy.js');
const { createProductionMemoryPolicy } = require('../../core/config/production-memory-policy.js');
const { sanitizeDerivedMemoryText } = require('../../memory/context/control-plane-boundary.js');
const {
  normalizeLegacyUserAddressForContext,
  renderLegacyGroupUserForContext,
  sanitizeLegacyGroupSummary,
} = require('../../channels/telegram/group/group-prompt.js');
const { acquireInstanceLock } = require('../../core/durable/instance-lock.js');
const { eventActivityWriter, EVENT_ACTIVITY_UNAVAILABLE, EVENT_ACTIVITY_RECOVERED } = require('../../core/durable/background-worker-state.js');
const { deployRoot } = require('../../core/config/deploy-root.js');
const { tetherMemoryPaths } = require('../../core/config/memory-backend.js');
const { readEnvFile } = require('../../core/config/env-file.cjs');
const { waitForWorkerStop, WORKER_STOP_LIMIT_MS } = require('../../core/transport/worker-stop.js');

const { createEventProviderCall, dropLoneSurrogates } = require('../../providers/helpers/event-card-provider.js');

// 只读历史：与 ConversationHistory._load/_normalizeLoaded 同形，但绝不写盘。
function createReadOnlyHistory(historyFile) {
  return {
    historyFile,
    getData() {
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT') return { rounds: [], summaryHistory: [] };
        throw error;
      }
      if (Array.isArray(parsed?.summaryHistory)) return parsed;
      const legacy = typeof parsed?.summary === 'string' ? parsed.summary.trim() : '';
      return { ...parsed, summaryHistory: legacy ? [{ text: legacy, at: null, roundCount: null }] : [] };
    },
    knownMemorySourceIds: () => [],
  };
}

function isQuotaOrRateLimit(error) {
  const status = Number(error?.status || 0);
  return status === 429 || status === 402
    || /quota|rate.?limit|insufficient|balance|额度|余额/i.test(String(error?.message || '') + String(error?.providerCode || ''));
}

function createEventWorker({
  manager,
  idleMs = 5 * 60 * 1000,
  busyMs = 2000,
  backoffMs = 10 * 60 * 1000,
  log = console.log,
  writeActivity = () => {},
} = {}) {
  let closed = false;
  let timer = null;
  let running = null;
  let controller;
  let checkpoint;
  let work;
  let stopping;
  let stopDeadline;
  let activityFailed = false;

  function publishActivity(state) {
    let outcome;
    try { outcome = writeActivity(state); } catch { outcome = 'unverified'; }
    const failed = outcome === 'unavailable' || outcome === 'unverified';
    if (failed !== activityFailed) {
      log(failed ? EVENT_ACTIVITY_UNAVAILABLE : EVENT_ACTIVITY_RECOVERED);
      activityFailed = failed;
    }
    return outcome !== 'unverified';
  }

  async function advance(signal) {
    try {
      signal.throwIfAborted();
      if (!publishActivity('busy')) return idleMs;
      const result = await manager.maintainEventsOne({
        maxEvents: 1, signal,
        onCheckpoint: (value) => { checkpoint = value; },
        onWork: (value) => { work = value; },
        stopDeadline: () => stopDeadline,
      });
      if (result?.status === 'event-progress') {
        log(`[event-worker] 推进 ${result.periodKey} 的事件卡`);
        return busyMs;
      }
      return idleMs;
    } catch (error) {
      if (signal.aborted) {
        if (error === signal.reason) return idleMs;
        throw error;
      }
      const wait = isQuotaOrRateLimit(error) || error?.code === 'HELPER_QUOTA_WAIT' ? backoffMs : idleMs;
      log(`[event-worker] 本轮失败，${Math.round(wait / 60000)} 分钟后再试：${diagnosticError(error)}`);
      return wait;
    } finally {
      running = null;
      if (!closed) publishActivity('idle');
    }
  }

  async function tick() {
    if (closed || running) return idleMs;
    controller = new AbortController();
    checkpoint = '尚未进入计划或卡片';
    work = '事件扫描';
    running = Promise.resolve().then(() => advance(controller.signal));
    return running;
  }

  function schedule(delay) {
    if (closed) return;
    timer = setTimeout(async () => {
      let next = idleMs;
      try { next = await tick(); } catch (error) {
        log(`[event-worker] 调度失败：${diagnosticError(error)}`);
      } finally { schedule(next); }
    }, delay);
  }

  return {
    tick,
    start() {
      if (closed) return;
      publishActivity('idle');
      schedule(busyMs);
    },
    close() {
      if (stopping) return stopping;
      closed = true;
      if (timer) clearTimeout(timer);
      const active = running;
      stopDeadline = performance.now() + WORKER_STOP_LIMIT_MS;
      controller?.abort();
      stopping = (async () => {
        publishActivity('stopping');
        if (!active) return true;
        const stopped = await waitForWorkerStop(active);
        log(`[event-worker] ${stopped ? '放弃' : '退出收尾超时'} ${work}｜检查点 ${checkpoint}`);
        return stopped;
      })();
      return stopping;
    },
  };
}

module.exports = { createEventProviderCall, createEventWorker, createReadOnlyHistory, isQuotaOrRateLimit, dropLoneSurrogates };

function startEventWorker() {
  require('../shared/log-stamp.js').installLogTimestamps();
  process.umask(0o077);
  const rootDir = deployRoot();
  const config = require('../../core/config/deployment-json.cjs').readDeploymentJson(path.join(rootDir, 'config.json'));
  if (config.memoryEventsInSeparateWorker !== true) {
    console.log('[event-worker] config.memoryEventsInSeparateWorker 未打开，事件卡仍由 memory worker 负责；本进程不工作');
    setInterval(() => {}, 1 << 30);
    return;
  }
  const env = { ...readEnvFile(path.join(rootDir, '.env.openrouter')), ...process.env };
  const eventTiers = require('../../providers/routing/background-stations.js').backgroundChainTiers({ env, config, session: runtimeName('eventSessionHeader'), log: console.log })
    .map((tier) => ({ apiKey: tier.apiKey, endpoint: tier.url, model: tier.model, station: tier.station,
      extraHeaders: tier.extraHeaders, extraBody: tier.extraBody }));
  const [firstEventTier = {}, ...restEventTiers] = eventTiers;
  const historyFile = path.join(rootDir, runtimeName('conversationHistoryFile'));
  const stateDir = path.resolve(config.memoryEventWorkerDir || `${historyFile}.event-worker`);
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const lock = acquireInstanceLock(path.join(stateDir, 'worker.lock'));
  const log = console.log;
  const memoryPolicy = normalizeMemoryPolicy(config.memoryPolicy || createProductionMemoryPolicy(requirePersonaSection('names')));
  const memoryPaths = tetherMemoryPaths(config);
  const resolvedFoldLogDir = config.memoryFoldLogDir || memoryPaths.memoryFoldLogDir || null;
  const resolvedCardDir = config.memoryCardDir || memoryPaths.memoryCardDir || null;
  const manager = new MemoryCardManager({
    history: createReadOnlyHistory(historyFile),
    foldLogDir: resolvedFoldLogDir,
    directory: resolvedCardDir,
    generateCard: createEventProviderCall({ ...firstEventTier, fallbacks: restEventTiers, log }),
    policy: config.memoryIntimacyPolicy || 'pending',
    autoGenerate: true,
    transcriptFile: `${historyFile}.transcript.jsonl`,
    memoryPolicy,
    // 与折叠、写卡共用同一份人物表（去掉真名的外部版）；读不到就照旧工作。
    characterRoster: require('../../memory/fold/production-fold-messages.js').FAMILY_ROSTER,
    sanitizeSummary: (text) => sanitizeDerivedMemoryText(sanitizeLegacyGroupSummary(text)),
    renderOwnerForContext: renderLegacyGroupUserForContext,
    normalizeLegacyOwnerAddressForContext: normalizeLegacyUserAddressForContext,
    log,
  });
  let baoer = null;
  if (config.searchMemoryCommand && config.searchMemoryCwd && resolvedFoldLogDir) {
    const { BaoerSearchClient } = require('../../tools/baoer-search-client.js');
    const { createEventHistorySearch } = require('../../memory/recall/event-history-search.js');
    baoer = new BaoerSearchClient({
      command: config.searchMemoryCommand,
      cwd: config.searchMemoryCwd,
      timeoutMs: Number(config.searchMemoryTimeoutMs) || 30_000,
      log: (line) => log(line),
    });
    manager.searchEventHistory = createEventHistorySearch({
      baoerSearch: baoer,
      foldLogDir: resolvedFoldLogDir,
      memoryPolicy,
      log,
    });
  }
  const worker = createEventWorker({ manager, log, writeActivity: eventActivityWriter(stateDir) });
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`[event-worker] 收到 ${signal}，等手上这一步做完再退出`);
    let exitCode = 1;
    try {
      exitCode = await worker.close() ? 0 : 1;
    } catch {
      log('[event-worker] 退出收尾失败');
    } finally {
      try { baoer?.stop?.(); } catch (_) {}
      lock.release();
    }
    process.exit(exitCode);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  log(`[event-worker] 已启动 pid=${process.pid} cards=${config.memoryCardDir}`);
  worker.start();
}
module.exports.startEventWorker = startEventWorker;

if (require.main === module) startEventWorker();

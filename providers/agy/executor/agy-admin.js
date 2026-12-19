// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

/*
 * agy-admin.js —— 管理操作和观察面：切主回复后端（setOwner）、切车道（setLane）、换 agy 模型（setModel）、describe
 * （从 agy-main-executor.js 拆出，行为不变）
 *
 * 这几样是面板按钮、终端命令、/model 菜单（engine-core.js 经执行器同名方法调进来）要的，改它们的原因是「管理面要什么」。
 * 没有自己的状态；收执行器实例，因为它们本来就是对整台执行器的操作（读各组件的运行态、改 owner、取消换窗、停客户端……）。
 */

const { withTimeout } = require('../acp/agy-acp-connection.js');
const { LANES, laneOwner, describeLanes } = require('./agy-lanes.js');
const { describeWindow } = require('../window/agy-window-limits.js');
const { currentRounds } = require('../window/agy-reseed.js');
const { recordLaneSwitch } = require('../switch-journal/event.js');

/** 执行器的观察面（engine-core.js describeModels 里的 agyMain 一格；前端、终端、/model 按钮都读它）。 */
function describeExecutor(ex) {
  const now = ex.now();
  const clientAlive = Boolean(ex.connection.client && ex.connection.client.isAlive && ex.connection.client.isAlive());
  let sessionModelId = null;
  try {
    if (clientAlive && ex.connection.attachedSessionId && typeof ex.connection.client.currentModelId === 'function') {
      sessionModelId = ex.connection.client.currentModelId(ex.connection.attachedSessionId) || null;
    }
  } catch (_) { sessionModelId = null; }
  return {
    enabled: true,
    journalErrors: ex.switchJournal?.errors ?? 0,
    owner: ex.state.owner,
    // 阶段 2：给前端、终端、/model 按钮的字段
    backend: ex.state.owner,
    modelSource: ex._modelSource(),
    configModelId: ex.config.modelId,
    models: ex.config.models.slice(),
    sessionModelId,
    window: describeWindow({ state: ex.state, lastContextSize: ex.lastContextSize, config: ex.config, limits: ex._windowLimits() }),
    idle: {
      clientAlive,
      idleStopped: Boolean(ex.connection.idleStoppedAt && !clientAlive && ex.state.sessionId),
      idleStoppedAt: ex.connection.idleStoppedAt ? new Date(ex.connection.idleStoppedAt).toISOString() : null,
    },
    lastRound: ex.lastRound ? { ...ex.lastRound } : null,
    files: { thoughts: ex.thoughtsFile, rounds: ex.roundsFile },
    availableModels: ex.modelGate.availableModels ? ex.modelGate.availableModels.slice() : null,
    availableModelsAt: ex.modelGate.availableModelsAt ? new Date(ex.modelGate.availableModelsAt).toISOString() : null,
    modelAvailable: ex._modelAvailability(ex._modelId()),
    modelUnavailable: ex.modelGate.modelUnavail ? {
      modelId: ex.modelGate.modelUnavail.modelId,
      since: new Date(ex.modelGate.modelUnavail.since).toISOString(),
      retryAt: new Date(ex.modelGate.modelUnavail.retryAt).toISOString(),
      failures: ex.modelGate.modelUnavail.failures,
      lastError: ex.modelGate.modelUnavail.lastError,
    } : null,
    sessionId: ex.state.sessionId,
    modelId: ex._modelId(),
    scope: ex.config.scope.slice(),
    contextUsed: ex.state.lastContextUsed,
    contextSize: ex.lastContextSize,
    lastReseedAt: ex.state.lastReseedAt,
    lastFallback: ex.state.lastFallback ? { ...ex.state.lastFallback } : null,
    dirty: ex.state.dirty,
    dirtyReason: ex.state.dirtyReason,
    quotaCooldownUntil: ex.connection.quotaCooldownUntil > now ? new Date(ex.connection.quotaCooldownUntil).toISOString() : null,
    // 模型拥挤或限流后的全线暂缓（号池开着时 accounts.busyUntil 也有一份，是毫秒）
    busyUntil: ex.connection.busyUntil > now ? new Date(ex.connection.busyUntil).toISOString() : null,
    consecutiveFailures: ex.consecutiveFailures,
    agyVersion: ex.state.agyVersion,
    clientAlive: Boolean(ex.connection.client && ex.connection.client.isAlive && ex.connection.client.isAlive()),
    transport: ex.config.transport.type,
    tools: ex.toolsConfig.enabled
      ? {
        enabled: true,
        serverName: ex.toolsConfig.serverName,
        exclude: ex.toolsConfig.exclude.slice(),
        listening: Boolean(ex.toolBridge && ex.toolBridge.isListening()),
        port: ex.toolBridge ? ex.toolBridge.boundPort : null,
        catalog: [...ex.toolCatalog.keys()].sort(),
        turnInFlight: Boolean(ex.toolTurn && !ex.toolTurn.closed),
      }
      : { enabled: false },
    reseed: ex.reseeder.describe(now),
    rewind: {
      enabled: Boolean(ex.rewindConfig.enabled),
      lastRedraw: ex.lastRedraw ? { ...ex.lastRedraw } : null,
    },
    lastSkip: ex.lastSkip ? { ...ex.lastSkip } : null,
    turnInFlight: ex.turnInFlight,
    idleStopMs: ex.config.idleStopMs,
    // 三路开关：私聊、心跳、群聊各自选 api 还是 agy；心跳和群聊只有私聊是 agy 时才生效
    lanes: describeLanes(ex.state, ex.lanes, ex.groupLaneConfig.zones, ex.heartbeatLaneConfig.burst === true),
    // 稿子被丢、窗已撤回干净后交给 API 的次数（不算 agy 失败，只供观察）
    discardedDrafts: ex.discardedDrafts,
    // 手上的开窗材料从哪来：这个进程里私聊记下的（live）、重启后从盘上读回的（disk）、还没有（null）
    windowInputSource: ex.windowInput ? ex.windowInputSource : null,
    // 多号自动换号：当前号、每个号的 label / 冷却到几点 / 模型满不满足、最近一次换号（没开号池时没有这一节）
    // 起形状见 agy-account-switch.js describe：enabled、active、pool、lastSwitch、busyUntil、usage（另留旧的 accounts、switching）
    ...(ex.accounts ? { accounts: ex.accounts.describe() } : {}),
    thoughtDelivery: ex.thoughtDelivery ? ex.thoughtDelivery.describe() : null,
  };
}

/**
 * 管理操作「某条车道走 api 还是 agy」（面板按钮、终端）。lane ∈ heartbeat | group，owner ∈ api | agy。
 * 只改这条车道的选择并落盘；私聊（owner）不动。切到 agy 时清掉这条车道的连续失败数和暂停标记。
 * 心跳、群聊的选择只有私聊是 agy 时才生效（窗靠私聊材料开）。
 */
async function setLane(ex, lane, owner, reason = 'manual-command') {
  if (!LANES.includes(lane)) throw new Error(`车道只能是 ${LANES.join(' 或 ')}，收到 ${lane}`);
  if (owner !== 'agy' && owner !== 'api') throw new Error(`车道后端只能是 api 或 agy，收到 ${owner}`);
  const key = `${lane}Owner`;
  const previous = laneOwner(ex.state, lane);
  recordLaneSwitch(ex, lane, previous, owner, reason, ex._save({ [key]: owner }));
  if (owner === 'agy') {
    ex.lanes[lane].consecutiveFailures = 0;
    ex.lanes[lane].pausedReason = null;
    ex.noticeTracker.reset(`${lane}-failures`);
  }
  ex.log(`${lane === 'heartbeat' ? '心跳' : '群聊'}车道 ${previous} → ${owner}${ex.state.owner !== 'agy' && owner === 'agy' ? '（私聊现在是 api，等私聊切回 agy 才生效）' : ''}`);
  return { previous, ...ex.describe() };
}

/**
 * 阶段 2：换 agy 模型（/model）。只认 agyMain.models 里的；null 或 'default' 回到配置默认。
 * 先落盘选择，再看能不能立刻对活会话 session/set_model（不换窗）；不能就等下一轮续接或开窗时用。
 * 每一轮送 prompt 前还会核对一次会话当前模型，所以这里切失败也不回滚选择。
 */
async function setModel(ex, modelId) {
  const clear = modelId === null || modelId === undefined || modelId === 'default';
  if (!clear && (typeof modelId !== 'string' || !ex.config.models.includes(modelId))) {
    const error = new Error(`模型 ${modelId} 不在允许清单里（agyMain.models）`);
    error.code = 'AGY_MODEL_NOT_ALLOWED';
    throw error;
  }
  const previous = ex._modelId();
  ex._save({ modelId: clear ? null : modelId });
  const target = ex._modelId();
  if (previous !== target && ex.modelGate.modelUnavail && ex.modelGate.modelUnavail.modelId !== target) {
    // 换了一个模型：旧的「不可用」不再管，退避清零（主人自己换的，不用再通知）
    ex.modelGate.modelUnavail = null;
    ex.reseeder.resetBackoff();
  }
  let applied = 'deferred';
  let applyError = null;
  const client = ex.connection.client;
  const sessionId = ex.connection.attachedSessionId;
  if (previous === target) {
    applied = 'unchanged';
  }
  if (client && client.isAlive && client.isAlive() && sessionId && sessionId === ex.state.sessionId
    && !ex.turnInFlight && !ex.reseeder.task && typeof client.setModel === 'function') {
    try {
      const current = typeof client.currentModelId === 'function' ? client.currentModelId(sessionId) : null;
      if (current !== target) {
        await withTimeout(Promise.resolve().then(() => client.setModel(sessionId, target)), ex.config.requestTimeoutMs + 5000, '切模型');
        applied = 'live';
      }
      ex._markModelAvailable(target);
    } catch (error) {
      applied = 'deferred';
      applyError = diagnosticError(error);
      if (ex._isModelUnavailableError(error)) ex._markModelUnavailable(target, error, { silent: true });
    }
  }
  const available = ex._modelAvailability(target);
  if (available === false && !applyError) {
    applyError = '此刻在 agy 的可用列表里没有这个模型';
    // 主人刚在按钮回执里看到了，不再另发通知；照常退避重试，回来时会说一次
    if (!ex.modelGate.modelUnavail || ex.modelGate.modelUnavail.modelId !== target) ex._markModelUnavailable(target, null, { silent: true });
  }
  // 还没开窗、手上有开窗材料、模型这一刻没被判为不可用：不等下一句，后台开窗
  if (ex.state.owner === 'agy' && !ex.state.sessionId && ex.windowInput && !ex.stopped && !ex._modelBlocked()) {
    const plan = ex.reseeder.plan(ex.windowInput, currentRounds(ex.host, ex.windowInput));
    if (plan.why && !plan.blocked) ex._startReseed(plan.why, ex.windowInput);
  }
  ex.log(`agy 模型 ${previous} → ${target}（${applied}${available === false ? '，此刻不可用' : ''}）`);
  return { previous, ...ex.describe(), modelId: target, applied, available, ...(applyError ? { applyError } : {}) };
}

/**
 * 管理操作「切主回复后端」。切到 agy：改 owner；需要开窗就立刻在后台开（手上有最近一轮私聊的开窗材料时），
 * 不等下一句；没有材料就等下一句私聊（那一句走 API，同时在后台开窗）。切回 api：改 owner，取消在途的换窗，停客户端。
 */
async function setOwner(ex, owner, reason = 'manual-command') {
  if (owner !== 'agy' && owner !== 'api') throw new Error(`主回复后端只能是 api 或 agy，收到 ${owner}`);
  const previous = ex.state.owner;
  recordLaneSwitch(ex, 'dm', previous, owner, reason, ex._save({ owner }));
  if (owner === 'agy') {
    ex.noticeTracker.reset();
    ex.consecutiveFailures = 0;
    ex.connection.clearQuotaCooldown();
    ex.reseeder.resetBackoff();
    if (ex.windowInput && !ex.stopped) {
      const plan = ex.reseeder.plan(ex.windowInput, currentRounds(ex.host, ex.windowInput));
      if (plan.why && !plan.blocked) ex._startReseed(plan.why, ex.windowInput);
    } else if (!ex.state.sessionId) {
      ex.log('切到 agy：手上还没有开窗材料，等下一句私聊（那一句走 API，同时在后台开窗）');
    }
  } else {
    await ex.reseeder.cancel('切回 api');
    ex._clearIdleTimer();
    await ex._disposeClient('切回 api');
    await ex._closeToolBridge('切回 api');
  }
  ex.log(`主回复后端 ${previous} → ${owner}`);
  return { previous, ...ex.describe() };
}

function getThoughtDelivery(ex) {
  if (!ex.thoughtDelivery) throw new Error('思考推送未初始化');
  return ex.thoughtDelivery.getConfig();
}

function setThoughtDelivery(ex, patch) {
  if (!ex.thoughtDelivery) throw new Error('思考推送未初始化');
  const result = ex.thoughtDelivery.setConfig(patch);
  ex.log(`思考推送开关更新：dm=${result.dm} heartbeat=${result.heartbeat} group=${result.group}`);
  return result;
}

module.exports = { describeExecutor, setLane, setModel, setOwner, getThoughtDelivery, setThoughtDelivery };

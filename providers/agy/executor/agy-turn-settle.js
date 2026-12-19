// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { rewindForTurn } = require('./agy-rewind-client.js');
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');

/*
 * agy-turn-settle.js —— 一轮的结局落账：第一稿作废/出错（fallback）、ask() 写完历史后推游标（afterCommit）、
 * 过了预检却被 ask 换掉的稿撤回或标脏（discardAcceptedDraft）（从 agy-main-executor.js 拆出，行为不变）
 *
 * 没有自己的状态；收执行器实例：结局要改的是执行器持有的状态文件（_save）、在途的那一轮（pending）、车道和连续失败计数、
 * 通知去重（_notifyOnce）、旁路记录（_writeRoundRecord），撤回要经执行器的 rewindFn（测试和试车脚本会替换的钩子），
 * 认证/额度/断线对连接做的事交给 ex.connection。
 */

const handoff = require('../handoff/agy-handoff.js');
const { DEFERRABLE_DIRTY } = require('./agy-main-config.js');
const { recordLaneSwitch } = require('../switch-journal/event.js');
const { laneOwner } = require('./agy-lanes.js');

// 第一稿作废或 agy 出错：会话标脏（下一轮换窗），记 lastFallback，按错误类型做额外动作。
// 失败分车道计数——心跳拍的失败只加心跳车道自己的数，满了只把心跳切回 API，私聊不受影响。
// 认证失败（agy 登录失效）是整条线的事，照旧连私聊一起切回 API；：号池开着、池里有别的号可换时改为换号（这一轮照旧走 API）。
// 模型拥挤或限流（busy）换号没用：不算失败、不因为它标脏，只记 lastFallback，整条 agy 线短暂缓（见 busyFallback）。
function fallback(ex, reason, error, { keepWindow = null, lane = 'dm' } = {}) {
  if (ex.connection.isBusyFailure(error)) return busyFallback(ex, reason, error);
  const at = new Date(ex.now()).toISOString();
  const laneState = lane !== 'dm' ? ex.lanes[lane] : null;
  ex.pending = null;
  // keepWindow（阶段 2 超时软处理）：不标脏，改为落调用方给的游标等字段
  const patch = keepWindow
    ? { ...keepWindow, lastFallback: { at, reason: `${reason}:window-kept`.slice(0, 200) } }
    : { dirty: true, dirtyReason: reason.slice(0, 120), lastFallback: { at, reason: reason.slice(0, 200) } };
  if (keepWindow) ex.log(`这一轮 agy 超时，cancel 已确认收尾：窗不作废，这一轮交给 API，下一轮补课时说明草稿没被采用（${reason}）`);
  ex.log(`这一轮 agy 的稿子不用，整轮交给 API 重做：${reason}${error ? `（${diagnosticError(error)}）` : ''}`);
  if (ex.connection.isAuthFailure(error) && ex.accounts && ex.accounts.onAuth(error)) {
    // 号池已接管（查网＋后台换号）：不累加 consecutiveFailures，免得中途把 owner 强切成 API 打断换号。
    ex.log('登录失效，交给号池换号');
    ex._save(patch);
    return;
  }
  if (ex.connection.isAuthFailure(error)) {
    const probe = typeof ex.networkReachable === 'function'
      ? ex.networkReachable
      : (typeof ex.config?.networkReachable === 'function' ? ex.config.networkReachable : null);
    if (probe && !ex.stopped) {
      ex._save(patch);
      Promise.resolve().then(() => probe()).then((reachable) => {
        if (ex.stopped) return;
        if (reachable === false) {
          ex.log('收到认证报错但外网不可达，按断网暂退：不永久切回 API');
          return;
        }
        authToApi(ex, patch);
      }, () => {
        if (!ex.stopped) authToApi(ex, patch);
      });
      return;
    }
    authToApi(ex, patch);
    return;
  }
  if (laneState) laneState.consecutiveFailures += 1;
  else ex.consecutiveFailures += 1;
  // 额度 → 冷却；起不来、断了、超时 → 停掉客户端（agy-acp-connection.js handleFailure）
  ex.connection.handleFailure(error);
  if (laneState && laneState.consecutiveFailures >= ex.config.maxConsecutiveFailures) {
    patch[`${lane}Owner`] = 'api';
    laneState.pausedReason = 'consecutive-failures';
    recordLaneSwitch(ex, lane, laneOwner(ex.state, lane), 'api', 'consecutive-failures', ex._save(patch));
    ex._notifyOnce(`${lane}-failures`, requirePersonaSection('ui').agyLaneFailures(requirePersonaSection('names'), lane, laneState, reason));
    return;
  }
  if (!laneState && ex.consecutiveFailures >= ex.config.maxConsecutiveFailures) {
    patch.owner = 'api';
    recordLaneSwitch(ex, 'dm', laneOwner(ex.state, 'dm'), 'api', 'consecutive-failures', ex._save(patch));
    ex._notifyOnce('failures', requirePersonaSection('ui').agyReplyFailures(requirePersonaSection('names'), ex.consecutiveFailures, reason));
    void ex._disposeClient('连续失败');
    void ex._closeToolBridge?.('连续失败切回 api');
    return;
  }
  ex._save(patch);
}

/** 登录失效、没有别的号可换：整条线切回 API、通知一次、停客户端（原来的做法；号池后台发现没号可换时也走这里）。 */
function authToApi(ex, patch = {}) {
  recordLaneSwitch(ex, 'dm', laneOwner(ex.state, 'dm'), 'api', 'auth', ex._save({ ...patch, owner: 'api' }));
  ex._notifyOnce('auth', requirePersonaSection('ui').AGY_AUTH_FAILURE);
  void ex._disposeClient('认证失败');
  void ex._closeToolBridge?.('认证失败切回 api');
}

/**
 * 拥挤或限流：这一轮交给 API，agy 线暂缓到报错里的重试时间（读不出按 2 分钟，最多 10 分钟），到点自己恢复。
 * 不加连续失败数、不因为它标脏（这一轮已经送出过东西时，送之前落下的「回合在途」照旧留着：窗里多了什么说不准，下一轮照规矩换窗）。
 */
function busyFallback(ex, reason, error) {
  const at = new Date(ex.now()).toISOString();
  ex.pending = null;
  ex.connection.handleFailure(error);
  ex.log(`这一轮 agy 撞上拥挤或限流，交给 API：${reason}${error ? `（${diagnosticError(error)}）` : ''}`);
  ex._save({ lastFallback: { at, reason: String(reason).slice(0, 200) } });
}

/** ask() 写完历史之后调用。只认这个执行器自己发出的候选；绝不抛。 */
async function afterCommit(ex, candidate) {
  try {
    const pending = ex.pending;
    if (!candidate?.agyTurn || !pending || pending.token !== candidate.agyTurn) return { ok: false, reason: 'not-agy-turn' };
    ex.pending = null;
    // 阶段 2：历史写成了，这一轮的记录和思考在这里落（带上 roundKey）；下面任何一步失败，finally 里照样写
    const record = pending.record || null;
    if (record) record.committed = true;
    let out = { ok: false, reason: 'error' };
    try {
      out = await afterCommitInner(ex, pending, record);
      // 写完历史、推完游标，窗该换了就在两轮之间当场后台换（开关 reseedBetweenTurns，绝不抛）
      if (out.ok) ex.reseeder.afterTurn('after-commit');
      return out;
    } finally {
      if (record) ex._writeRoundRecord(record);
      if (out.ok && record) ex.thoughtDelivery?.scheduleAdoptedTurn?.(record, { lane: pending.lane, chatTitle: record.chatTitle || null });
    }
  } catch (error) {
    try { ex._markDirtyOnly('after-commit-error'); } catch (_) { /* ignore */ }
    ex.log(`写完历史后的收尾出错（已吞掉，下一轮换窗）：${diagnosticError(error)}`);
    return { ok: false, reason: 'error' };
  }
}

/**
 * agy 这一稿过了预检，ask 后面却没把它写进历史（「说查了却没查 / 查证提醒」的重写把它换掉了）时调，
 * 代替 afterCommit。游标不推。按「agy 稿被丢」处理：撤回开着、这一轮没经引擎工具产生副作用、窗还是送稿那一扇
 * → 把这一轮从窗里撤回，状态放回这一轮开始前（不标脏、不算失败）；否则标脏（下一轮换窗）、算这条车道一次失败。
 * 只认这个执行器自己发出的候选；绝不抛。
 */
async function discardAcceptedDraft(ex, token, reason = 'discarded') {
  const why = String(reason || 'discarded').slice(0, 120);
  let pending = null;
  try {
    pending = ex.pending;
    if (!token || !pending || pending.token !== token) return { ok: false, reason: 'not-agy-turn' };
    ex.pending = null;
    const record = pending.record || null;
    const info = pending.discard || null;
    const lane = pending.lane || 'dm';
    const rewindCfg = ex.rewindConfig;
    const canRewind = Boolean(info && rewindCfg.enabled && !info.sideEffects && Array.isArray(info.heads) && info.heads.length
      && !ex.stopped && !ex.reseeder.task && !ex.turnInFlight && ex.state.sessionId === info.sessionId);
    // 另有一轮正占着这扇窗（!ex.turnInFlight 不成立）时不撤，按撤不回处理（标脏、下一轮换窗），免得把那一轮的在途标记清掉
    let out = null;
    if (canRewind) {
      ex.log(`第一稿过了预检，但 ask() 换成了重写的那份（${why}），把这一轮从窗里撤回（${info.heads.length} 条 prompt，不重抽）`);
      ex.turnInFlight = true;
      try {
        await ex._disposeClient('撤回');
        const startedAt = ex.now();
        out = await rewindForTurn(() => ex.rewindFn({
          socketPath: rewindCfg.socketPath, sessionId: info.sessionId, heads: info.heads.slice(), timeoutMs: rewindCfg.timeoutMs,
        }));
        if (!Number.isFinite(Number(out.ms))) out.ms = ex.now() - startedAt;
      } finally {
        ex.turnInFlight = false;
        ex._armIdleTimer();
      }
    }
    if (out && out.ok) {
      ex._save({ ...info.before, lastFallback: { at: new Date(ex.now()).toISOString(), reason: `discarded:${why}:rewound`.slice(0, 200) } });
      ex.discardedDrafts += 1;
      if (lane !== 'dm' && ex.lanes[lane]) ex.lanes[lane].discarded += 1;
      if (record) { record.outcome = 'agy-discarded-api'; record.reason = why; }
      ex.log(`撤回成功（撤掉 ${out.removed ?? '?'} 条，${out.ms}ms），窗回到这一轮之前；这一轮发出去的是重写的那份（${why}）`);
    } else {
      if (out) ex.log(`撤回失败，窗里留着这一稿，标脏`);
      ex._fallback(why, null, { lane });
      if (record) {
        record.outcome = 'agy-rejected-api-rewrite';
        record.reason = why;
        if (out) record.rewindFailed = String(out.reason || 'unknown').slice(0, 160);
      }
    }
    if (record) {
      record.committed = null;
      ex._writeRoundRecord(record);
      if (lane !== 'dm' && ex.lanes[lane]) {
        ex.lanes[lane].last = { at: new Date(ex.now()).toISOString(), outcome: record.outcome, reason: record.reason };
      }
    }
    return { ok: true, rewound: Boolean(out && out.ok) };
  } catch (error) {
    try { ex._markDirtyOnly(`discard-error:${why}`.slice(0, 120)); } catch (_) { /* ignore */ }
    try { if (pending && pending.record) ex._writeRoundRecord(pending.record); } catch (_) { /* ignore */ }
    ex.log(`丢弃已过预检的稿时出错（已吞掉，下一轮换窗）：${diagnosticError(error)}`);
    return { ok: false, reason: 'error' };
  }
}

async function afterCommitInner(ex, pending, record) {
  const rounds = ex.host?.history?.getData?.()?.rounds || [];
  const causal = handoff.causalKeyOf(pending.causalIds);
  let index = -1;
  for (let i = rounds.length - 1; i >= 0; i -= 1) {
    const round = rounds[i];
    if (causal ? handoff.causalKeyOf(round.causalIds) === causal : (!round.causalIds?.length && round.user === pending.userText)) {
      index = i;
      break;
    }
  }
  if (index < 0) {
    ex._markDirtyOnly('committed-round-not-found');
    return { ok: false, reason: 'committed-round-not-found' };
  }
  if (record) record.roundKey = handoff.roundKey(rounds[index]);
  const advanced = handoff.advanceCursor({
    cursor: pending.cursor,
    activeRounds: rounds.slice(0, index + 1),
    renderRound: ex.renderRound,
    expectedRoundKeys: [handoff.roundKey(rounds[index])],
    at: new Date(ex.now()).toISOString(),
  });
  if (!advanced.ok) {
    ex.log(`游标推不动（${advanced.reason}），这扇窗标脏`);
    ex._markDirtyOnly(`advance-failed:${advanced.reason}`);
    return { ok: false, reason: advanced.reason };
  }
  // 本轮在途时一律写的是 turn-in-flight；写历史成功了，才恢复原来那条可拖的脏（只有可拖的会走到这里）
  const prev = pending.prevDirty || { dirty: false, reason: null };
  let dirty = Boolean(prev.dirty && DEFERRABLE_DIRTY.has(prev.reason));
  let dirtyReason = dirty ? prev.reason : null;
  const compacted = handoff.shouldReseed({
    contextUsed: pending.contextUsed,
    contextSize: ex.lastContextSize || ex.config.contextSizeHint,
    softLimit: Number.MAX_SAFE_INTEGER,
    hardRatio: 1,
    previousContextUsed: pending.previousContextUsed,
  });
  if (compacted.reason === 'agy-compacted') {
    ex.log(`agy 用量从 ${pending.previousContextUsed} 掉到 ${pending.contextUsed}，像是它自己压缩了，这扇窗标脏`);
    dirty = true;
    dirtyReason = 'agy-compacted';
  }
  if (pending.lane !== 'dm' && ex.lanes[pending.lane]) ex.lanes[pending.lane].consecutiveFailures = 0;
  else ex.consecutiveFailures = 0;
  ex._save({
    cursor: advanced.cursor,
    lastDynamicHashes: pending.dynamicHashes,
    lastContextUsed: pending.contextUsed,
    dirty,
    dirtyReason,
    // 心跳那一拍的 JSON 原文、群聊批的回复 JSON 留在窗里了：下一轮私聊提醒一句
    ...(pending.lane === 'heartbeat' ? { heartbeatInWindow: { at: new Date(ex.now()).toISOString(), runId: pending.runId || null } } : {}),
    ...(pending.lane === 'group' ? { groupInWindow: { at: new Date(ex.now()).toISOString(), chatId: pending.chatId || null } } : {}),
  });
  return { ok: true };
}

module.exports = { fallback, busyFallback, authToApi, afterCommit, discardAcceptedDraft, afterCommitInner };

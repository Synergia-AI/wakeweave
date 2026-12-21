// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

/*
 * agy-reseed.js —— 换窗：要不要换（计划）、后台开新窗（交接包分段送进新会话）、失败退避（从 agy-main-executor.js 拆出，行为不变）
 *
 * 状态（只放内存，归 AgyReseeder）：在途的那次换窗 task（同一时刻至多一个）、连续失败数 failures、退避到 retryAt、
 *   最近一次失败 lastFailure、最近一次完成 lastDone、探测用的会话 probeSessionId。
 *   执行器上 reseedTask / reseedFailures / reseedRetryAt / reseedLastFailure / reseedLastDone / probeSessionId 是转发到这里的读写口。
 * 为什么持有执行器实例（this.ex）：换窗要按原来的顺序调执行器自己的那几样——状态落盘 _save、追加给 agy 的提示 _systemPromptAppend、
 *   窗口指纹、换窗线、模型可用性、起客户端、工具通道令牌 _mcpServers、失败记账 _fallback，交接每一段还要经执行器的
 *   _sendSegment（测试和试车脚本会替换的钩子），所以不能在这里绑死其中任何一个。
 * 对外接口：plan(input, rounds)、start(why, input)、cancel(reason)、wait(timeoutMs)、describe(now)、resetBackoff()；
 *   加 waitFor(timeoutMs, signal)（撞上换窗的那一轮等它）、afterTurn(source)（两轮之间当场换窗）；
 *   纯函数 windowFingerprint、ownerActiveRecently、ownerLastActiveAt、currentRounds。
 */

const handoff = require('../handoff/agy-handoff.js');
const { estimateTokens } = require('../../../core/history/conversation-history.js');
const { AgyProtocolError } = require('../acp/agy-acp-client.js');
const { withTimeout, errorKind } = require('../acp/agy-acp-connection.js');
const { INTERRUPTED_CODE, DEFERRABLE_DIRTY, OUTPUT_STATION, OUTPUT_STATION_LABEL, sha256 } = require('../executor/agy-main-config.js');
const { byteLength, splitForPrompts, handoffSegmentText, SEGMENT_OVERHEAD_BYTES } = require('../handoff/agy-prompt-split.js');
const { slowBlocks, memoryTextForHandoff } = require('../executor/agy-prompt-blocks.js');
const { usageForLog } = require('../executor/agy-turn-result.js');
const { fingerprintOnly } = require('./agy-window-input.js');
const { catalogShape } = require('../tools/agy-tool-catalog.js');

// 窗口指纹的版本：指纹算法一变，旧窗一律当「可拖的变化」，空闲时换一次
const WINDOW_FINGERPRINT_VERSION = 2;

// ── 窗口指纹、换窗计划、后台换窗──

/**
 * 「开窗以后改不了的东西」的指纹：追加给 agy 的系统提示（人设 + 规则）、工具开关、开窗时交给 agy 的工具清单。
 * 工具清单只取每个工具的名字和参数名：说明文字和参数的 enum 里有逐轮变化的东西（记感受工具的 sourceIds 就是本轮的
 * causalIds），把它们算进来指纹就每轮都变、窗永远「该换」。清单在 tools/list 时由 agy 读一次，这里只防「多了/少了工具」。
 */
function windowFingerprint(append, { toolsEnabled, catalog, isExcluded }) {
  let tools = null;
  if (toolsEnabled) tools = catalogShape(catalog, isExcluded);
  return sha256(JSON.stringify({ v: WINDOW_FINGERPRINT_VERSION, prompt: sha256(append), toolsEnabled, tools }));
}

/** 人类最后一轮私聊或终端的时刻（毫秒）；找不到或时间读不出是 NaN。 */
function ownerLastActiveAt(rounds) {
  for (let i = rounds.length - 1; i >= 0; i -= 1) {
    const zones = rounds[i]?.provenance?.trustZones;
    // 阶段 2：终端里聊天也算「人类正在聊」（原来只数私聊），换窗同样为它往后拖
    if (Array.isArray(zones) && zones.length && zones.every((z) => z === 'dm' || z === 'terminal')) {
      return Date.parse(rounds[i].ts);
    }
  }
  return NaN;
}

/** 人类最近在不在聊（私聊或终端的最后一轮离现在不到 ownerActiveWindowMs）：在聊就把可拖的换窗往后拖。 */
function ownerActiveRecently(rounds, now, ownerActiveWindowMs) {
  const at = ownerLastActiveAt(rounds);
  return Number.isFinite(at) && now - at < ownerActiveWindowMs;
}

// 往后拖的换窗：人类停够 ownerActiveWindowMs 之后再多等这么久才判，免得卡在边界上又判成「正聊着」
const DEFER_SLACK_MS = 1000;

/** 换窗用的历史视图：引擎里活的 active 轮优先，没有就用 input 带来的。 */
function currentRounds(host, input) {
  const live = host?.history?.getData?.()?.rounds;
  return Array.isArray(live) ? live : (Array.isArray(input?.rounds) ? input.rounds : []);
}

class AgyReseeder {
  constructor(ex) {
    this.ex = ex;
    // （只放内存）
    this.task = null;         // 后台换窗：同一时刻至多一个
    this.failures = 0;
    this.retryAt = 0;
    this.lastFailure = null;
    this.lastDone = null;
    // 阶段 2：选中的模型不可用时留着的探测会话（只放内存）
    this.probeSessionId = null;
    // 人类正聊着、可拖的换窗往后拖时，等人类停够了再在两轮之间换的定时器（只放内存）
    this.deferTimer = null;
  }

  /** 换窗的退避清零（切回 agy、换了模型、模型又能用了）。 */
  resetBackoff() {
    this.failures = 0;
    this.retryAt = 0;
  }

  /** 观察面里的换窗状态（describe().reseed、waitForReseed 的返回值）。 */
  describe(now = this.ex.now()) {
    const task = this.task;
    return {
      state: task ? 'running' : 'idle',
      why: task ? task.why : null,
      startedAt: task ? new Date(task.startedAt).toISOString() : null,
      phase: task ? task.phase : null,
      segment: task && task.segment ? `${task.segment.index}/${task.segment.total}` : null,
      failures: this.failures,
      lastFailure: this.lastFailure ? { ...this.lastFailure } : null,
      nextRetryAt: this.retryAt > now ? new Date(this.retryAt).toISOString() : null,
      lastDone: this.lastDone ? { ...this.lastDone } : null,
    };
  }

  /**
   * 这一轮开始时要不要换窗。返回 { why, deferred, blocked, catchUp, windowSha, append }：
   *   why 非空 = 必须先换窗（这一轮走 API，后台换）；deferred = 该换但可拖、人类正聊着，先用旧窗；
   *   blocked = 人设加规则超过单条上限，根本开不了窗。
   */
  plan(input, rounds) {
    const ex = this.ex;
    const { text: append } = ex._systemPromptAppend(input);
    if (byteLength(append) > ex.config.maxPromptBytes) {
      return { why: null, deferred: false, blocked: 'system-prompt-too-large', append, windowSha: null, catchUp: null };
    }
    const windowSha = ex._windowFingerprint(append);
    if (!ex.state.sessionId || !ex.state.cursor) return { why: 'no-session', deferred: false, blocked: null, append, windowSha, catchUp: null };
    // 游标里记的是「这扇窗实际装着的那份」的指纹，没换窗之前不更新；变了就一直算可拖的脏，等人类停下来换
    const windowChanged = ex.state.cursor.windowSha256 !== windowSha;
    // 脏分两种：agy 那边多了一份没进历史的东西（第一稿被打回、出错、被中止、写历史前崩了）→ 下一轮必换；
    // 只是窗旧了（版本变、自己压缩、人设规则工具清单变）→ 按 shouldReseed 的规矩，人类正聊着就往后拖。
    const forced = ex.state.dirty && !DEFERRABLE_DIRTY.has(ex.state.dirtyReason);
    // 软线、硬线按当前选中模型的压缩线算（换了模型就按新模型的），硬线到了人类正聊着也换
    const limits = ex._windowLimits();
    // 手上只有重启后从盘上读回的开窗材料时本来就开不了新窗（start 会回 needs-live-input），
    // 可拖的换窗（软线、窗旧了）就跟人类正聊着一样先拖着、接着用旧窗，等下一句私聊再换；硬线和必换的脏照旧不拖。
    // 读回的材料够开窗（v2 完整读回）时它和在线那份一样，只看人类是不是正聊着；
    // 只有「开不了窗」的那份（v1、开关关掉……，见 agy-window-input.js fingerprintOnly）才额外往后拖。
    const ownerActive = ex._ownerActiveRecently(rounds);
    const diskOnly = fingerprintOnly(input);
    const decision = handoff.shouldReseed({
      contextUsed: ex.state.lastContextUsed,
      contextSize: limits.hard,
      softLimit: limits.soft,
      hardRatio: 1,
      ownerActiveRecently: forced ? false : (ownerActive || diskOnly),
      dirty: ex.state.dirty || windowChanged,
      previousContextUsed: undefined, // agy 自己压缩在 afterCommit 里比对，标成脏
    });
    if (decision.reseed) {
      const why = decision.reason === 'dirty'
        ? (ex.state.dirty ? `dirty:${ex.state.dirtyReason || '-'}` : 'window-changed')
        : decision.reason;
      return { why, deferred: false, blocked: null, append, windowSha, catchUp: null };
    }
    const catchUp = handoff.buildCatchUp({ activeRounds: rounds, cursor: ex.state.cursor, renderRound: ex.renderRound, estimateTokens });
    if (catchUp.needsReseed) return { why: `cursor:${catchUp.reason}`, deferred: false, blocked: null, append, windowSha, catchUp: null };
    const deferredReason = decision.deferred
      ? `${decision.reason === 'dirty' && !ex.state.dirty ? 'window-changed' : decision.reason}${ownerActive ? '，用户正在私聊' : '，开窗材料是重启后读回的，等下一句私聊'}`
      : null;
    return { why: null, deferred: Boolean(decision.deferred), deferredReason, blocked: null, append, windowSha, catchUp };
  }

  /**
   * 后台开窗。这一轮不等它（调用方这一轮走 API）。同一时刻至多一个；退避期内不开。
   * reseedWaitMs > 0 时调用方改为等它开好再交给 agy（AgyTurnRun.waitForReseed），这里的做法不变。
   * 返回 'started' | 'running' | 'backoff' | 'stopped' | 'no-history' | 'model-unavailable' | 'needs-live-input'。
   */
  start(why, input) {
    const ex = this.ex;
    if (ex.stopped || ex.state.owner !== 'agy') return 'stopped';
    if (this.task) return 'running';
    // 重启后从盘上读回、只够算指纹的那份开窗材料（没有记忆卡、快照外摘要这些交接要的东西）开不了窗：照旧等下一句私聊。
    // v2 完整读回的那份够开窗，和在线那份一样往下走（判断只在 agy-window-input.js fingerprintOnly 一处）
    if (fingerprintOnly(input)) {
      ex.log(`需要开窗（${why}），但手上的开窗材料是重启后从盘上读回的，不够做交接；等下一句私聊再开`);
      return 'needs-live-input';
    }
    const now = ex.now();
    if (ex._modelBlocked() || ex._modelWindowTooSmall()) return 'model-unavailable';
    if (this.retryAt > now) return 'backoff';
    // 交接包取「开始这一刻」的历史视图，游标以它为准；之后长出来的轮（包括触发这次换窗、正走 API 的那一轮）由补课送进去。
    const rounds = currentRounds(ex.host, input).slice();
    if (!rounds.length) {
      // active 是空的（刚 reset、或者全新）：开出来的窗游标是空的，空游标认不出之后的轮有没有被折叠走，
      // 补课永远接不上（agy-handoff verifyPrefix 的规矩）。等历史里有了第一轮再开。
      return 'no-history';
    }
    const task = { why, startedAt: now, phase: 'starting', segment: null, controller: new AbortController(), promise: null };
    this.task = task;
    this._clearDeferTimer();
    const meanwhile = ex.config.reseedWaitMs > 0
      ? `换完之前进来的轮先等它（最多 ${Math.round(ex.config.reseedWaitMs / 1000)} 秒）`
      : '换完之前私聊都走 API';
    ex.log(`后台换窗开始（${why}）：开始时 active ${rounds.length} 轮；${meanwhile}`);
    task.promise = this.run(task, input, rounds)
      .catch((error) => ex.log(`后台换窗收尾出错（已吞掉）：${diagnosticError(error)}`))
      .finally(() => {
        if (this.task === task) this.task = null;
        if (!ex.stopped) ex._armIdleTimer();
      });
    return 'started';
  }

  async run(task, input, rounds) {
    const ex = this.ex;
    const aborted = () => ex.stopped || task.controller.signal.aborted || ex.state.owner !== 'agy';
    try {
      task.phase = 'client';
      // 换窗前先断开已有挂旧会话的 ACP 客户端，令旧 agy acp 及其 agy-tools-mcp-shim 随连接回收。
      if (ex.toolsConfig?.enabled && ex.connection.client && (ex.connection.attachedSessionId || ex.state.sessionId)) {
        await ex._disposeClient('换窗回收旧会话与工具子进程');
      }
      const client = await withTimeout(ex._ensureClient(), ex.config.startTimeoutMs + 10000, '起 agy（换窗）');
      if (aborted()) throw ex._interruptedError();
      await this.reseed(client, input, rounds, task.why, task);
      this.failures = 0;
      this.retryAt = 0;
      this.lastDone = { at: new Date(ex.now()).toISOString(), why: task.why, sessionId: ex.state.sessionId };
    } catch (error) {
      if (aborted() || error?.code === INTERRUPTED_CODE) {
        ex.log(`后台换窗被取消（${task.why}）：${ex.stopped ? '停机' : ex.state.owner !== 'agy' ? '切回 api' : '取消'}`);
        return;
      }
      if (ex._isModelUnavailableError(error)) {
        // 阶段 2：不是 agy 坏了，是选中的模型此刻没有。不算连续失败、不切回 api、不替人类换模型；
        // 按 60 秒起翻倍、最长 10 分钟退避，从可用变不可用时通知一次
        const u = ex._markModelUnavailable(ex._modelId(), error);
        this.retryAt = u.retryAt;
        this.lastFailure = { at: new Date(ex.now()).toISOString(), reason: 'model-unavailable', why: task.why };
        return;
      }
      this.failures += 1;
      const delay = Math.min(ex.config.reseedBackoffMaxMs, ex.config.reseedBackoffBaseMs * (2 ** (this.failures - 1)));
      this.retryAt = ex.now() + delay;
      const reason = `reseed-failed:${errorKind(error)}:${error?.code || 'error'}`;
      this.lastFailure = { at: new Date(ex.now()).toISOString(), reason, why: task.why };
      ex.log(`后台换窗失败第 ${this.failures} 次（${task.why}）：${diagnosticError(error)}；`
        + `${Math.round(delay / 1000)} 秒内不再试，这期间私聊走 API`);
      // 额外动作（认证→切回 api、额度→冷却、连续失败到阈值→切回 api 并通知一次）照「agy 失败」那一套
      ex._fallback(reason, error);
    }
  }

  /** 取消在途的后台换窗并等它收尾（有上限）；往后拖的换窗定时器一并清掉。 */
  async cancel(reason) {
    const ex = this.ex;
    this._clearDeferTimer();
    const task = this.task;
    if (!task) return;
    try { task.controller.abort(Object.assign(new Error(`换窗取消：${reason}`), { code: INTERRUPTED_CODE })); } catch (_) { /* ignore */ }
    try {
      await withTimeout(task.promise, ex.config.stopTimeoutMs, '等后台换窗收尾');
    } catch (error) {
      ex.log(`后台换窗没在时限内收尾（${reason}）：${diagnosticError(error)}`);
    }
  }

  /** 等后台换窗结束（测试和运维用）。没有在途的就立刻返回。 */
  async wait(timeoutMs = 60000) {
    const task = this.task;
    if (!task) return this.describe();
    await withTimeout(task.promise, timeoutMs, '等后台换窗');
    return this.describe();
  }

  /**
   * 撞上后台换窗的那一轮等它。不抛；返回 { state, waitedMs, why }：
   *   state = 'idle'（本来就没有）| 'done'（换窗收尾了，成没成看之后的计划）| 'timeout'（过了上限）| 'aborted'（让位信号）。
   */
  async waitFor(timeoutMs, signal = null) {
    const ex = this.ex;
    const task = this.task;
    if (!task) return { state: 'idle', waitedMs: 0, why: null };
    const started = ex.now();
    let timer = null;
    let onAbort = null;
    const races = [
      task.promise.then(() => 'done', () => 'done'),
      new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), timeoutMs); }),
    ];
    if (signal) {
      races.push(new Promise((resolve) => {
        if (signal.aborted) { resolve('aborted'); return; }
        onAbort = () => resolve('aborted');
        signal.addEventListener('abort', onAbort, { once: true });
      }));
    }
    const state = await Promise.race(races);
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
    return { state, waitedMs: ex.now() - started, why: task.why };
  }

  /**
   * 一轮写完历史之后（afterCommit），或往后拖的定时器到点时调：
   * 窗该换了就当场在后台换，不占下一轮；人类正聊着（可拖的换窗被往后拖）就记一个定时器，等人类停够了再判一次。
   * 另一轮在途、已在换窗、不是 agy、没有私聊记下的开窗材料、模型此刻不可用时什么都不做。绝不抛。
   */
  afterTurn(source = 'after-commit') {
    const ex = this.ex;
    try {
      this._clearDeferTimer();
      if (!ex.config.reseedBetweenTurns || ex.stopped || ex.state.owner !== 'agy' || !ex.windowInput) return 'skip';
      if (this.task || ex.turnInFlight) return 'busy';
      if (ex._modelBlocked() || ex._modelWindowTooSmall()) return 'skip';
      const rounds = currentRounds(ex.host, ex.windowInput);
      const plan = this.plan(ex.windowInput, rounds);
      if (plan.blocked) return 'blocked';
      if (plan.why) {
        const started = ex._startReseed(plan.why, ex.windowInput);
        if (started === 'started') ex.log(`两轮之间换窗（${plan.why}，${source}）：不占下一轮`);
        return started;
      }
      // 仅有指纹时，等再久也补不出交接材料；下一轮带来完整输入后再判。
      if (plan.deferred && !fingerprintOnly(ex.windowInput)) this._armDeferTimer(rounds);
      return plan.deferred ? 'deferred' : 'none';
    } catch (error) {
      ex.log(`两轮之间判换窗出错（已吞掉，下一轮照常判）：${diagnosticError(error)}`);
      return 'error';
    }
  }

  /** 往后拖的换窗：人类最后一轮私聊过了 ownerActiveWindowMs 再判一次（判的时候另一轮在途就不换，那一轮收尾会再判）。 */
  _armDeferTimer(rounds) {
    const ex = this.ex;
    const last = ownerLastActiveAt(rounds);
    if (!Number.isFinite(last)) return;
    const delay = Math.max(0, last + ex.config.ownerActiveWindowMs - ex.now()) + DEFER_SLACK_MS;
    this.deferTimer = setTimeout(() => {
      this.deferTimer = null;
      this.afterTurn('owner-idle');
    }, delay);
    if (typeof this.deferTimer.unref === 'function') this.deferTimer.unref();
  }

  _clearDeferTimer() {
    if (this.deferTimer) clearTimeout(this.deferTimer);
    this.deferTimer = null;
  }

  async reseed(client, input, rounds, why, task = null) {
    const ex = this.ex;
    const started = ex.now();
    const signal = task ? task.controller.signal : null;
    const { text: systemPromptAppend } = ex._systemPromptAppend(input);
    // 人设加规则超过单条上限不开窗（agy 对追加有没有同样的静默截断没实测过，宁可不开）
    if (byteLength(systemPromptAppend) > ex.config.maxPromptBytes) {
      throw new AgyProtocolError(`人设加规则 ${byteLength(systemPromptAppend)} 字节，超过单条上限 ${ex.config.maxPromptBytes}`, { code: 'AGY_SYSTEM_PROMPT_TOO_LARGE' });
    }
    const windowSha = ex._windowFingerprint(systemPromptAppend);
    const wantModel = ex._modelId();
    // 阶段 2：选中的模型上次判为不可用、手上有一个探测用的空会话 → 先续接它看看可用列表，还不可用就不新开会话
    // （否则每次重试都在 agy 磁盘上留一个空会话，而 agy 的会话文件不许自动清理）
    if (ex.modelGate.modelUnavail && ex.modelGate.modelUnavail.modelId === wantModel && this.probeSessionId && typeof client.resumeSession === 'function') {
      if (task) task.phase = 'probe-model';
      let probed = null;
      try {
        probed = await client.resumeSession(this.probeSessionId, { mcpServers: [] });
      } catch (error) {
        ex.log(`探测会话续接不上（${diagnosticError(error)}），丢掉它，改为新开`);
        this.probeSessionId = null;
      }
      if (probed) {
        ex._noteAvailable(probed.availableModelIds);
        if (ex._modelAvailability(wantModel) === false) {
          throw Object.assign(new AgyProtocolError(`模型 ${wantModel} 仍不在可用列表里（探测会话）`, { code: 'AGY_MODEL_UNAVAILABLE' }),
            { availableModelIds: probed.availableModelIds || [] });
        }
      }
    }
    if (task) task.phase = 'new-session';
    const prevSessionId = ex.state.sessionId;
    let session;
    let tokenRotated = false;
    try {
      const mcpServers = await ex._mcpServers(input, { rotate: true, grace: true });
      tokenRotated = Boolean(ex.toolBridge);
      session = await client.newSession({
        systemPromptAppend,
        modelId: wantModel,
        mcpServers,
      });
    } catch (error) {
      if (tokenRotated) ex.toolBridge?.rollbackTokenRotation?.();
      // 会话建好了、只是切不到选中的模型：留着它当探测会话，下次先续接它看可用列表
      if (ex._isModelUnavailableError(error) && error.sessionId) this.probeSessionId = error.sessionId;
      throw error;
    }
    let result = null;
    let older;
    let slow;
    let pkg;
    let texts;
    const usages = [];
    try {
      ex._noteAvailable(session.availableModelIds);
      ex._markModelAvailable(wantModel);
      ex.connection.attachedSessionId = null;
      if (signal?.aborted || ex.stopped) throw ex._interruptedError();
      // 更早的原文：以 active 最早一轮为界从逐字档倒读，不整读文件；每读一块让一次事件循环
      if (task) task.phase = 'read-transcript';
      older = ex.host?.history?.transcriptFile
        ? await handoff.readOlderTurnsAsync({
          transcriptFile: ex.host.history.transcriptFile,
          beforeRound: rounds[0] || null,
          tokenTarget: ex.config.rawTokenTarget,
          estimateTokens,
          renderRound: ex.renderRound,
        }, { signal })
        : { turns: [], stoppedBy: 'no-transcript' };
      if (signal?.aborted || ex.stopped) throw ex._interruptedError();
      slow = slowBlocks(input);
      const followupText = Object.values(slow).filter(Boolean).join('\n\n');
      pkg = handoff.buildHandoffPackage({
        memorySnapshot: input.compiledMemory || null,
        memoryText: memoryTextForHandoff(input),
        followupText,
        activeRounds: rounds,
        olderTurns: older.turns || [],
        renderRound: ex.renderRound,
        estimateTokens,
        rawTokenTarget: ex.config.rawTokenTarget,
        at: new Date(ex.now()).toISOString(),
      });
      if (!pkg.ok) throw new AgyProtocolError(`交接包拼不出来：${pkg.reason}`, { code: 'AGY_HANDOFF_BUILD' });
      // 超过单条上限就在轮与轮之间拆成几段，一段一段送，每段都要 end_turn、过截断自检才送下一段；每段各自的时限。
      const segments = splitForPrompts(pkg.text, ex.config.maxPromptBytes - SEGMENT_OVERHEAD_BYTES);
      texts = segments.length === 1 ? [pkg.text] : segments.map((s, i) => handoffSegmentText(s, i, segments.length));
      if (task) task.phase = 'handoff';
      for (let i = 0; i < texts.length; i += 1) {
        if (task) task.segment = { index: i + 1, total: texts.length };
        ({ result } = await ex._sendSegment(client, session.sessionId, texts[i], {
          label: `交接 ${i + 1}/${texts.length}`,
          timeoutMs: ex.config.handoffTimeoutMs,
          turnContext: { kind: 'handoff', segment: i + 1, segments: texts.length },
          prevUsedHint: i === 0 ? 0 : null,
          requireEndTurn: true,
          outerSignal: signal,
        }));
        usages.push(result.usage);
      }
      if (signal?.aborted || ex.stopped) throw ex._interruptedError();
    } catch (error) {
      if (tokenRotated) ex.toolBridge?.rollbackTokenRotation?.();
      // 交接失败或被取消：这扇新窗作废（会话号清掉，下一次从头开窗）
      ex.connection.attachedSessionId = null;
      if (!ex.stopped) ex._save({ sessionId: null, cursor: null, dirty: true, dirtyReason: 'handoff-failed' });
      throw error;
    }
    if (tokenRotated) ex.toolBridge?.commitTokenRotation?.();
    if (prevSessionId && prevSessionId !== session.sessionId) client.forgetSession?.(prevSessionId);
    ex.connection.attachedSessionId = session.sessionId;
    if (Number.isFinite(Number(result.contextSize))) ex.lastContextSize = Number(result.contextSize);
    const slowHashes = handoff.diffDynamicBlocks({ blocks: slow }).hashes;
    const cursor = { ...pkg.cursor, windowSha256: windowSha };
    ex._save({
      sessionId: session.sessionId,
      cursor,
      lastDynamicHashes: slowHashes,
      lastContextUsed: Number.isFinite(Number(result.contextUsed)) ? Number(result.contextUsed) : null,
      dirty: false,
      dirtyReason: null,
      lastReseedAt: new Date(ex.now()).toISOString(),
      agyVersion: client.agentInfo?.version || ex.state.agyVersion || null,
      // 新窗里没有心跳、群聊的 JSON 原文（交接里那几轮是投影），不用再提醒
      heartbeatInWindow: null,
      groupInWindow: null,
    });
    for (const usage of usages) {
      ex.host?._logUsage?.(usageForLog(usage), {
        purpose: 'agy-handoff', provider: OUTPUT_STATION, stationLabel: OUTPUT_STATION_LABEL, model: ex._modelId(),
      });
    }
    ex.log(`换窗完成（${why}）会话 ${String(session.sessionId).slice(0, 8)} 交接 ${texts.length} 段 ${pkg.stats.totalChars} 字 ≈${pkg.stats.totalTokens} token`
      + ` agy 报告已用 ${result.contextUsed ?? '?'}`
      + `（卡 ${pkg.stats.memoryTokens}、原文 ${pkg.stats.rawTokens}：active ${pkg.stats.activeRoundCount} 轮 + 更早 ${pkg.stats.olderRoundCount} 轮，逐字档 ${older.stoppedBy}）`
      + ` 回复 ${String(result.text || '').length} 字 用时 ${ex.now() - started}ms`);
    return session.sessionId;
  }
}

module.exports = {
  AgyReseeder,
  windowFingerprint,
  ownerActiveRecently,
  ownerLastActiveAt,
  currentRounds,
  WINDOW_FINGERPRINT_VERSION,
};

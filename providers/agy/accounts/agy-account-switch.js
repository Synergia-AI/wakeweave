// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { accountFailure } = require('./agy-account-client.js');
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

/*
 * agy-account-switch.js —— 多个小号自动换号：额度用完 → 标冷却 → 挑下一个号 → 断开 agy 连接 → 请小帮手换凭据 → 通知
 * （agyMain.accounts.enabled 不是 true 时执行器上没有这个对象，一切照旧）
 *
 * 号池的状态（池里有哪些号、现役、冷却、模型列表、最近一次换号）归 agy-account-pool.js；这里只管「什么时候换、怎么换」。
 * 换号 = 断开当前 ACP 连接（agy 进程随之退出）→ 小帮手（agy-account-client.js 连它的 unix socket）把现役两个凭据文件换成目标号的
 * → 下一轮 ensureClient 起的新进程就是新号；会话文件不跟着号走，执行器下一轮会 resumeSession 同一个会话。
 *
 * 来路：
 *   · 一轮里撞上额度（switchInTurn，agy-turn-quota.js 调）：这一轮正在途，直接换；换完预算够，由调用方在新号上重发一次；
 *   · 别处的额度报错（onQuota，AgyAcpConnection.handleFailure 调，含后台换窗失败）：后台换，先等回合和换窗结束；
 * · 新号连上后发现没有当前选中的模型（onModelUnavailable，AgyModelGate 调）：后台换到下一个；绝不改角色选的模型。
 * · 登录失效（onAuth，agy-turn-settle.js fallback 调）：这个号标「需要重新登录」并冷却 1 小时，有别的号就后台换过去；
 * · 提前换号（agy-account-usage-policy.js maybeEarlySwitch）：新鲜读数显示当前组快用完了，在两轮之间换；
 *   另有手动换（manualSelect，面板按钮）：冷却中的号也照换，这是主人的决定。
 * 额度读数开着时（accounts.usage.enabled），额度报错先核实一次再决定换不换（agy-account-usage-policy.js verifyQuota）：
 *   读数说还够 → 按拥挤处理（不换号、不冷却账号，整条线短暂缓）；读数说真用完了 → 这个组冷却到桶的重置时刻再换；读不到 → 照旧。
 * 额度报错一来，同步先给 agy 一段短冷却（hold），免得换号期间新的一轮又去连旧号；换好清掉，没号可换或小帮手失败就退回原来的行为
 * （全局冷却：全冷却时到池里最早恢复的时刻，小帮手失败时按 quotaCooldownMs，这期间走 API）。
 *
 * 运行中加号：号池在列号、挑号、描述之前经 agy-account-roster.js 看一眼配置里的号池名单，只收新增的号，不用重启。
 * 状态（只放内存）：running（在跑的那一次换号，同一时刻至多一个）、tasks（后台任务，测试用 settle() 等）、handled（已经处理过的错误对象，防重复标记）。
 * 小帮手的调用（switchFn、statusFn、usageFn）可替换，测试和试车脚本用。令牌内容这里一概不碰，日志只写号的 id。
 */

const path = require('node:path');
const { AgyAccountPool, POOL_FILE_NAME, accountName, formatShanghai } = require('./agy-account-pool.js');
const { AgyAccountRoster } = require('./agy-account-roster.js');
const { deployPath } = require('../../../core/config/deploy-root.js');
const { requestAccountSwitch, requestAccountStatus, requestAccountUsage } = require('./agy-account-client.js');
const { AgyUsageReader } = require('./agy-account-usage-reader.js');
const { modelGroupOf } = require('./agy-model-groups.js');
const policy = require('./agy-account-usage-policy.js');

const sleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });

const REASON_TEXT = Object.freeze({
  'not-in-pool': '这个号不在池里',
  'switch-in-progress': '正在换号，稍后再点',
  busy: 'agy 正忙（回合或换窗还没结束），稍后再点',
  'acp-busy': '旧的 agy 进程还没退干净，稍后再点',
  stopped: '引擎正在停机',
});
const reasonText = (reason) => REASON_TEXT[reason] || String(reason || 'unknown').slice(0, 120);
/** 给主人看的号名：池外的 _main 就是主人的大号。 */
const nameOf = (id) => accountName(id) || '当前这个号';

class AgyAccountSwitcher {
  constructor({ cfg, pool, roster, connection, fallbackCooldownMs, now, log, notify, notifyOnce, modelId, isBusy, isStopped, afterSwitched, busyPause = null, authFallback = () => {}, recordSwitch = null, networkReachable = null }) {
    this.cfg = cfg;
    this.pool = pool;
    this.roster = roster;
    this.connection = connection;
    this.fallbackCooldownMs = fallbackCooldownMs;
    this.now = now;
    this.recordSwitch = recordSwitch;
    this.log = log;
    this.notify = notify;
    this.notifyOnce = notifyOnce;
    this.modelId = modelId;
    this.networkReachable = typeof networkReachable === 'function' ? networkReachable : null;
    this.isBusy = isBusy;
    this.isStopped = isStopped;
    this.afterSwitched = afterSwitched;
    this.busyPause = busyPause || ((error) => this.connection.pauseForBusy(error));
    this.authFallback = authFallback; // 登录失效又没号可换：原来的做法（整条线切回 API、通知、停客户端），由执行器给
    this.switchFn = requestAccountSwitch;
    this.statusFn = requestAccountStatus;
    const usageCfg = cfg.usage || { enabled: false };
    this.usageFn = () => requestAccountUsage({ socketPath: this.cfg.socketPath, timeoutMs: usageCfg.usageTimeoutMs });
    this.running = null;
    this.tasks = new Set();
    this.handled = new WeakSet();
    // 额度读数（只查现役号）：数据来源是 usageFn 这个小接口；读成功之后看要不要提前换号（核实额度那一次除外）
    this.usage = new AgyUsageReader({
      cfg: usageCfg,
      pool,
      fetch: () => this.usageFn(),
      now: () => this.now(),
      log: (message) => this.log(message),
      isSwitching: () => this.running,
      onReading: (reading, reason) => { if (reason !== 'quota') policy.maybeEarlySwitch(this, reading); },
    });
    this.usage.start();
  }

  /** 按执行器接好依赖（都包成函数，用到时才读执行器的字段）。 */
  static forExecutor(ex, cfg = ex.config.accounts) {
    // 运行中加号去看的配置文件：缺省就是引擎启动时读的那份（引擎入口读的是它同目录的 config.json）
    const roster = new AgyAccountRoster({
      file: cfg.configFile || deployPath('config.json'),
      cfg,
      minIntervalMs: cfg.rosterCheckMs,
      now: () => ex.now(),
      log: (message) => ex.log(message),
    });
    const pool = new AgyAccountPool({
      file: path.join(path.dirname(ex.stateFile), POOL_FILE_NAME),
      accounts: cfg.pool,
      cooldownMs: cfg.accountCooldownMs,
      now: () => ex.now(),
      log: (message) => ex.log(message),
      beforeRead: () => roster.check(),
    });
    roster.attach(pool);
    return new AgyAccountSwitcher({
      cfg,
      pool,
      roster,
      connection: ex.connection,
      fallbackCooldownMs: ex.config.quotaCooldownMs,
      now: () => ex.now(),
      log: (message) => ex.log(message),
      notify: (text) => ex.notify(text),
      recordSwitch: ex.switchJournal && ((event) => ex.switchJournal.record(event)),
      busyPause: (error) => ex.connection.pauseForBusy(error),
      authFallback: () => require('../executor/agy-turn-settle.js').authToApi(ex),
      networkReachable: typeof ex.host?.networkReachable === 'function' ? () => ex.host.networkReachable() : null,
      notifyOnce: (key, text) => ex._notifyOnce(key, text),
      modelId: () => ex._modelId(),
      isBusy: () => Boolean(ex.connection.isBusy()),
      isStopped: () => ex.stopped,
      // 换号之后：旧号的可用模型列表、「模型不可用」的退避都作废，等新号连上重新报；换窗的退避清零
      afterSwitched: () => {
        ex.modelGate.availableModels = null;
        ex.modelGate.availableModelsAt = null;
        ex.modelGate.modelUnavail = null;
        ex.reseeder.resetBackoff();
      },
    });
  }

  activeId() { return this.pool.active(); }

  /** agy 报上来的可用模型（经 AgyModelGate.noteAvailable）：记在现役号名下。 */
  noteModels(list) { this.pool.noteModels(this.pool.active(), list, this.now()); }

  /**
   * describe().accounts（配电室和 /model 面板读同一份）：
   *   { enabled, active, pool: [{ id, label, state, cooldowns, usage }], lastSwitch: { at, from, to, reason, ok, detail, ms } | null,
   * busyUntil: 毫秒 | null, usage: { enabled, account, at, error, groups }, switching, accounts（兼容旧格式）}
   */
  describe() {
    const now = this.now();
    const d = this.pool.describe(now, this.modelId());
    const busy = Number(this.connection.busyUntil) || 0;
    return {
      enabled: true,
      switching: Boolean(this.running),
      active: d.active,
      pool: d.pool,
      accounts: d.accounts,
      lastSwitch: d.lastSwitch,
      busyUntil: busy > now ? busy : null,
      usage: this.usage.describe(),
    };
  }

  /** 停机：清掉额度读数的定时器。 */
  stop() { this.usage.stop(); }

  /** 面板「刷新额度」：查一次现役号（读成功后顺带判提前换号）。返回 { ok, error? }。 */
  async refreshUsage() {
    const out = await this.usage.refresh('manual');
    return out.ok ? { ok: true } : { ok: false, error: out.error };
  }

  /** 等所有后台任务结束（测试和运维用）。 */
  async settle() {
    while (this.tasks.size) await Promise.allSettled([...this.tasks]);
  }

  track(promise) {
    const task = Promise.resolve(promise).catch((error) => this.log(`换号后台任务出错（已吞掉）：${diagnosticError(error)}`));
    this.tasks.add(task);
    task.finally(() => this.tasks.delete(task));
    return task;
  }

  /** 先占住 agy 一小段时间：换号期间新的一轮不要去连旧号（复用额度冷却那条通路）。 */
  hold() {
    this.connection.holdQuotaCooldown(this.now() + this.cfg.timeoutMs + this.cfg.idleWaitMs);
  }

  /** 问小帮手现役的是哪个号，和记着的对一下（池外的 _main 也认）。问不到不要紧，用记着的。 */
  async syncActive() {
    try {
      const out = await this.statusFn({ socketPath: this.cfg.socketPath });
      if (out && out.ok === true && typeof out.active === 'string') return this.pool.adoptActive(out.active);
    } catch (_) { /* 用记着的 */ }
    return false;
  }

  // ── 额度报错 ──

  /**
   * 先核实（读数开着时），再标现役号在当前模型所在组冷却，挑下一个。
   * 返回 { from, mark, modelId, group, next } 或 { busy: true, ... }（读数说这个组还够：按拥挤处理，什么都不标）。
   */
  async decide(error) {
    await this.syncActive();
    const from = this.pool.active();
    const modelId = this.modelId();
    const group = modelGroupOf(modelId);
    const verdict = await policy.verifyQuota(this, from, group);
    if (verdict.verdict === 'available') return { busy: true, from, modelId, group, verdict };
    const now = this.now();
    const mark = verdict.verdict === 'exhausted' && verdict.until
      ? this.pool.markUntil(from, group, verdict.until, { reason: String(error && error.message || error || 'quota'), basis: 'usage' })
      : this.pool.markQuota(from, error, now, group);
    return { from, mark, modelId, group, next: this.pool.pickNext(modelId, now) };
  }

  /** 核实之后不是真的用尽：放掉换号占住的那段冷却，整条线按拥挤短暂缓。 */
  treatAsBusy(info, error) {
    this.connection.clearQuotaCooldown();
    const until = this.busyPause(error);
    this.log(`报了额度用尽，但读数显示还剩 ${policy.remainingText(info.verdict)}，按拥挤处理（不换号、不冷却账号），暂缓到 ${new Date(until).toISOString()}`);
  }

  /** 没有能换的号：退回原来的行为，全局冷却到池里最早恢复的时刻（没有就按 quotaCooldownMs），通知一次。 */
  noPeer({ from, modelId }) {
    const now = this.now();
    const until = this.pool.earliestRecovery(modelId, now);
    const cool = until !== null ? until : now + this.fallbackCooldownMs;
    this.connection.setQuotaCooldown(cool);
    const others = this.pool.ids().filter((id) => id !== from);
    const why = !others.length ? '池里只有这一个号' : until !== null ? '其余的号都在冷却' : '其余的号不是在冷却，就是没有当前选的模型';
    this.log(`没有能换的号（${why}），全局冷却到 ${new Date(cool).toISOString()}`);
    this.notifyOnce(`accounts-no-peer:${Math.floor(cool / 60000)}`,
      `[bridge-status] agy 的 ${nameOf(from)} 额度用完了，${why}，私聊先走 API，到 ${formatShanghai(cool)} 东八区再试。`);
  }

  /**
   * 别处的额度报错（AgyAcpConnection.handleFailure 调）。号池接管：返回 true，由连接不再设全局 30 分钟冷却。
   * 真正的标记、挑号、换号在后台做，换号前先等回合和换窗结束。
   */
  onQuota(error) {
    if (this.handled.has(error)) return true;
    this.handled.add(error);
    this.hold();
    this.track((async () => {
      const info = await this.decide(error);
      if (info.busy) { this.treatAsBusy(info, error); return; }
      if (!info.next) { this.noPeer(info); return; }
      await this.finishBackground(info);
    })());
    return true;
  }

  async finishBackground(info) {
    const out = await this.runSwitch(info.next, { reason: 'quota', from: info.from });
    if (out.ok) this.announce({ ...info, to: info.next, reason: 'quota', resent: false });
    return out;
  }

  /**
   * 一轮里撞上额度（agy-turn-quota.js 调）。remaining() 是这一轮整轮预算还剩多少毫秒。
   * 返回 { switched:true, info, out }：已经换好，由调用方决定要不要在新号上重发（并调 announce 通知）；
   * { switched:false }：没换（没号可换、预算不够改成后台换、小帮手失败），调用方照旧把错误往上抛，这一轮走 API；
   * { switched:false, busyError }：核实下来不是真的用尽，调用方改抛 busyError（按拥挤落账：不算失败）。
   */
  async switchInTurn(error, remaining, round = {}) {
    if (this.handled.has(error)) return { switched: false };
    this.handled.add(error);
    this.hold();
    const info = await this.decide(error);
    if (info.busy) {
      this.treatAsBusy(info, error);
      return { switched: false, busyError: policy.busyErrorFrom(error) };
    }
    if (!info.next) { this.noPeer(info); return { switched: false }; }
    // 预算不够在这一轮里等换号：这一轮照旧走 API，换号放后台，下一轮起用新号
    if (remaining() < this.cfg.minBudgetMs) {
      this.track(this.finishBackground(info));
      return { switched: false };
    }
    const out = await this.runSwitch(info.next, { reason: 'quota', from: info.from, inTurn: true, ...round });
    return out.ok ? { switched: true, info, out } : { switched: false };
  }

  // ── 新号没有当前模型 ──

  /** AgyModelGate.markUnavailable 之后调：现役号已知的列表里没有选中的模型、池里有别的号有（或没见过列表）就后台换过去。 */
  onModelUnavailable(modelId) {
    if (this.running || this.isStopped()) return;
    const from = this.pool.active();
    if (this.pool.modelFit(from, modelId) !== false) return;
    const next = this.pool.pickNext(modelId, this.now());
    if (!next) return;
    this.track(this.runSwitch(next, { reason: 'model-missing', from }).then((out) => {
      if (out.ok) this.announce({ from, to: next, reason: 'model-missing', modelId, resent: false });
    }));
  }

  // ── 登录失效 ──

  /**
   * agy 登录失效（agy-turn-settle.js fallback 调，同步返回）：
   *   池里看起来有别的号可换 → 返回 true（调用方不切回 API），后台：问小帮手现役是哪个号 → 现役号（在池里的话）标「需要重新登录」
   *   并冷却 1 小时 → 挑下一个号换过去（原因记 auth）；真挑不出来（现役和记着的不一样之类）→ 退回原来的行为 authFallback()（切回 API）。
   *   一个都没有 → 现役号照样标记，返回 false，调用方照旧切回 API。
   */
  onAuth(error) {
    if (this.handled.has(error)) return true;
    this.handled.add(error);
    if (this.running || this.isStopped()) return false;
    const recorded = this.pool.active();
    const hasNext = Boolean(this.pool.pickNext(this.modelId(), this.now()));
    if (!hasNext && !this.networkReachable) {
      this.pool.markAuth(recorded, error, this.now());
      this.log(`${nameOf(recorded)} 登录失效，池里没有别的号能换`);
      return false;
    }
    this.hold();
    this.track((async () => {
      // 先查外网通不通：断网期间 agy 无法验票会吐 -32000，绝不可把全池账号连环标成 needsLogin。
      if (this.networkReachable) {
        let reachable;
        try { reachable = await this.networkReachable(); } catch (_) { reachable = undefined; }
        if (reachable === false) {
          this.connection.clearQuotaCooldown();
          this.log(`${nameOf(recorded)} 收到认证报错但外网不可达，按断网暂退：不标 needsLogin、不换号、不降级 API`);
          return;
        }
      }
      await this.syncActive();
      const from = this.pool.active();
      this.pool.markAuth(from, error, this.now());
      const next = this.pool.pickNext(this.modelId(), this.now());
      if (!next) {
        this.connection.clearQuotaCooldown();
        this.log(`${nameOf(from)} 登录失效，池里没有别的号能换，退回原来的做法`);
        this.authFallback(error);
        return;
      }
      const out = await this.runSwitch(next, { reason: 'auth', from });
      if (out.ok) this.announce({ from, to: next, reason: 'auth', resent: false });
    })());
    return true;
  }

  // ── 手动 ──

  /** 面板按钮：换到 id 号。冷却中的号也照换（主人的决定），要等回合和换窗结束。返回 { ok, active?, from?, unchanged?, reason? }。 */
  async manualSelect(id) {
    if (!this.pool.has(id)) return { ok: false, reason: 'not-in-pool' };
    if (this.running) return { ok: false, reason: 'switch-in-progress' };
    await this.syncActive();
    if (this.pool.active() === id) return { ok: true, unchanged: true, active: id };
    const before = this.connection.quotaCooldownUntil;
    this.hold();
    const out = await this.runSwitch(id, { reason: 'manual', from: this.pool.active(), manual: true });
    if (out.ok) this.pool.manualSelect(id); // 主人选的号，之前的冷却记号作废
    else this.connection.setQuotaCooldown(before); // 没换成，原来的冷却照旧
    return out;
  }

  // ── 换号本身 ──

  /** 同一时刻至多一次。返回 { ok, from, to, ms } 或 { ok:false, reason }。 */
  runSwitch(to, opts) {
    if (this.running) return Promise.resolve({ ok: false, reason: 'switch-in-progress' });
    const task = this.doSwitch(to, opts).finally(() => { if (this.running === task) this.running = null; });
    this.running = task;
    return task;
  }

  /** 等没有回合和换窗在途（真时钟，最多 idleWaitMs）。 */
  async waitIdle() {
    const end = Date.now() + this.cfg.idleWaitMs;
    while (this.isBusy()) {
      if (this.isStopped()) return { ok: false, reason: 'stopped' };
      if (Date.now() >= end) return { ok: false, reason: 'busy' };
      await sleep(100);
    }
    return { ok: true };
  }

  async doSwitch(to, { reason, from = null, inTurn = false, manual = false, quiet = manual, lane, roundId }) {
    if (!inTurn) {
      const idle = await this.waitIdle();
      if (!idle.ok) return this.fail(to, idle.reason, { reason, from, quiet, lane, roundId });
    }
    if (this.isStopped()) return this.fail(to, 'stopped', { reason, from, quiet, lane, roundId });
    await this.usage.waitFetch(); // 正在查额度：小帮手那边和换号共用一把锁，等它查完
    // 断开当前连接（agy 进程随之退出）：小帮手要确认没有旧进程活着才动凭据
    await this.connection.dispose('换号');
    let out;
    try {
      out = await this.switchFn({ socketPath: this.cfg.socketPath, to, timeoutMs: this.cfg.timeoutMs });
    } catch (error) {
      out = { ok: false, reason: 'helper-refused' };
    }
    if (!out || typeof out !== 'object') out = { ok: false, reason: 'bad-result' };
    if (out.ok !== true) return this.fail(to, String(out.reason || 'refused'), { reason, from, quiet, lane, roundId });
    const previous = typeof out.previous === 'string' ? out.previous : from;
    const at = this.now();
    this.pool.recordSwitch({ at, from: previous, to, reason, ok: true, ms: Number.isFinite(Number(out.ms)) ? Number(out.ms) : null });
    this.recordSwitch?.({ at, kind: 'account_switch', lane, roundId, from: previous, to, reason, outcome: 'ok' });
    this.connection.clearQuotaCooldown();
    this.afterSwitched();
    this.log(`换号完成（${reason}）：${previous || '?'} → ${to}，小帮手用时 ${out.ms ?? '?'}ms`);
    return { ok: true, from: previous, to, ms: out.ms ?? null, active: to };
  }

  /**
   * 换号没成。额度、登录失效引起的换号退回原来的行为（全局冷却 quotaCooldownMs）并通知一次；
   * quiet（手动、提前换号）只记下来：手动的原因交给面板，提前换号的原号还能用，什么都不用退。
   */
  fail(to, why, { reason, from, quiet, lane, roundId }) {
    const detail = accountFailure(why);
    const at = this.now();
    if (why !== 'stopped') this.pool.recordSwitch({ at, from, to, reason, ok: false, detail });
    this.recordSwitch?.({ at, kind: 'account_switch', lane, roundId, from, to, reason, outcome: 'failed' });
    this.log(`换号没成（${reason}，${from || '?'} → ${to}）：${detail}`);
    if (!quiet && why !== 'stopped') {
      this.connection.setQuotaCooldown(this.now() + this.fallbackCooldownMs);
      this.notifyOnce(`accounts-switch-failed:${reason}:${detail}`,
        `[bridge-status] agy 想从 ${nameOf(from)} 换到 ${nameOf(to)}，但没换成（${reasonText(detail)}），私聊先走 API，`
        + `${Math.round(this.fallbackCooldownMs / 60000)} 分钟后再试。`);
    }
    return { ok: false, reason: detail };
  }

  /** 换成之后的通知（只发给主人，经执行器的 notify）。resent：这一轮有没有在新号上重发。 */
  announce({ from, mark, to, reason, modelId, resent }) {
    const who = nameOf(from);
    const cooled = mark ? `（${mark.basis === 'default' ? '估计' : ''}冷却到 ${formatShanghai(mark.until)} 东八区）` : '';
    const head = reason === 'model-missing' ? `agy 的 ${who} 没有现在选的 ${modelId}`
      : reason === 'auth' ? `agy 的 ${who} 登录失效了，需要重新登录`
        : reason === 'early' ? `agy 的 ${who} 额度快用完了${cooled}，提前换号`
          : `agy 的 ${who} 额度用完了${cooled}`;
    const tail = resent ? `这一轮在 ${to} 上重发了。` : reason === 'quota' ? `这一轮走了 API，下一轮起用 ${to}。` : `下一轮起用 ${to}。`;
    void this.notify(`[bridge-status] ${head}，已换到 ${to}，${tail}`);
  }
}

function createAccountSwitcher(ex) {
  return ex.config.accounts && ex.config.accounts.enabled ? AgyAccountSwitcher.forExecutor(ex) : null;
}

/**
 * 引擎的「刷新额度」入口（engine-core.refreshAgyUsage 调）。没开号池或读数没开就抛（文字直接给主人看）；
 * 查询本身失败不抛，返回 { ok:false, error }，面板如实写出来。
 */
async function refreshUsage(agyMain) {
  const accounts = agyMain && agyMain.accounts;
  if (!accounts) throw new Error('没有启用号池（agyMain.accounts）');
  if (!accounts.usage.enabled) throw new Error('额度读数没开（agyMain.accounts.usage.enabled）');
  return accounts.refreshUsage();
}

/** 引擎的「手动换号」入口（engine-core.setAgyAccount 调）：没成功就抛，错误文字直接给主人看。 */
async function selectAccount(agyMain, accountId) {
  const accounts = agyMain && agyMain.accounts;
  if (!accounts) throw new Error('没有启用号池（agyMain.accounts）');
  const out = await accounts.manualSelect(String(accountId));
  if (!out.ok) throw new Error(`换号没成：${reasonText(out.reason)}`);
  return { active: out.active, previous: out.from ?? null, unchanged: Boolean(out.unchanged) };
}

module.exports = { AgyAccountSwitcher, createAccountSwitcher, selectAccount, refreshUsage, reasonText, nameOf };

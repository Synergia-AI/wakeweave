// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { accountFailure } = require('./agy-account-client.js');
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

/*
 * agy-account-usage-reader.js —— 额度读数的「什么时候查、查完记到哪」
 *
 * 只查现役号（小帮手那边也只认 ACTIVE 那个号）；其它号显示上一次的读数和读数时间（记在号池里，重启后还在）。
 * 查的时机由调用方决定：面板「刷新额度」（reason 'manual'）、撞到额度报错之后（'quota'）、refreshMinutes 大于 0 时的定时（'timer'）。
 * 同一时刻的并发查询合并成一次（后来的拿同一个结果）。
 * 查之前等正在跑的换号结束（小帮手那边两件事共用一把锁，撞上了会回 busy）；换号这边开跑前也会等正在跑的这一次查完（waitFetch），
 * 两边都只在「对方开跑之前」等，不会互等。
 *
 * 数据来源是一个小接口 fetch() → { ok:true, account, groups } | { ok:false, reason }（默认连小帮手的 usage 操作；测试换成假的）。
 * 读数关着（usage.enabled 不是 true）时 refresh 直接回 { ok:false, error:'disabled' }，什么都不做。
 * 状态（只放内存）：inFlight（合并用的那次查询）、fetching（正在等小帮手的那一次）、timer。读数本身归号池（pool.noteUsage）。
 */

const { normalizeUsageReport } = require('./agy-account-usage.js');

class AgyUsageReader {
  constructor({ cfg, pool, fetch, now, log, isSwitching = () => null, onReading = () => {} }) {
    this.cfg = cfg || { enabled: false };
    this.pool = pool;
    this.fetch = fetch;
    this.now = now;
    this.log = log;
    this.isSwitching = isSwitching; // 返回正在跑的那次换号的 Promise，没有返回 null
    this.onReading = onReading;     // (reading, reason)：每次读成功之后调（提前换号在这里判）
    this.inFlight = null;
    this.fetching = null;
    this.timer = null;
  }

  get enabled() { return Boolean(this.cfg.enabled); }

  /** 查一次。返回 { ok:true, reading } 或 { ok:false, error }，绝不抛。并发的调用合并成一次。 */
  refresh(reason = 'manual') {
    if (!this.enabled) return Promise.resolve({ ok: false, error: 'disabled' });
    if (this.inFlight) return this.inFlight;
    const task = this.run(reason).finally(() => { if (this.inFlight === task) this.inFlight = null; });
    this.inFlight = task;
    return task;
  }

  /** 换号开跑前调：等正在等小帮手的这一次查完（没有就立刻返回）。 */
  async waitFetch() {
    if (this.fetching) await this.fetching.catch(() => {});
  }

  async run(reason) {
    for (let switching = this.isSwitching(); switching; switching = this.isSwitching()) {
      await Promise.resolve(switching).catch(() => {});
    }
    // 这一行和上面的判断在同一拍里：换号要么已经在跑（上面等过了），要么之后才开跑（会等 fetching）
    const fetching = Promise.resolve().then(() => this.fetch());
    this.fetching = fetching;
    let raw;
    try {
      raw = await fetching;
    } catch (error) {
      raw = { ok: false, reason: 'helper-refused' };
    } finally {
      if (this.fetching === fetching) this.fetching = null;
    }
    const at = this.now();
    if (!raw || raw.ok !== true) {
      const error = accountFailure(raw?.reason || 'bad-result');
      const who = this.pool.active();
      this.pool.noteUsage(who, { at, error });
      this.log(`额度读数没成（${reason}，号 ${who || '?'}）：${error}`);
      return { ok: false, error };
    }
    const reading = normalizeUsageReport(raw, at);
    if (!reading.account) return { ok: false, error: 'no-account' };
    this.pool.adoptActive(reading.account);
    this.pool.noteUsage(reading.account, { at, groups: reading.groups });
    this.pool.clearNeedsLogin(reading.account); // 读得出来说明这个号的登录是好的
    this.log(`额度读数（${reason}，号 ${reading.account}，小帮手 ${raw.ms ?? '?'}ms）：${reading.groups.length} 个组`);
    try { this.onReading(reading, reason); } catch (error) { this.log(`读数之后的处理出错（已吞掉）：${diagnosticError(error)}`); }
    return { ok: true, reading };
  }

  /** refreshMinutes 大于 0 才定时；定时器 unref，停机时 stop() 清掉。 */
  start() {
    const minutes = Number(this.cfg.refreshMinutes);
    if (!this.enabled || !(minutes > 0) || this.timer) return false;
    this.timer = setInterval(() => { void this.refresh('timer'); }, minutes * 60 * 1000);
    this.timer.unref?.();
    return true;
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  /** describe().accounts.usage：现役号最近一次读数（读数时间、失败原因、规范化的组）。 */
  describe() {
    const account = this.pool.active();
    const u = account ? this.pool.usageOf(account) : null;
    return {
      enabled: this.enabled,
      account: account || null,
      at: u ? u.at : null,
      error: u?.error ? accountFailure(u.error) : null,
      groups: u ? u.groups : [],
    };
  }
}

module.exports = { AgyUsageReader };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const fs = require('node:fs');

// 断路器（手写，非 opossum）：跳闸后 dormant。只因断网跳的，由 provider-circuit-recovery.js 在网通后合上；
// 别的原因跳的，人工删 .circuit-state 才恢复。
// 跳闸前最近这么多次失败都验过是整机断网，才算「只因断网」。
const OFFLINE_STREAK = 3;

class CircuitBreaker {
  constructor({ circuitFile, tripThreshold = 5, log = console.log }) {
    this.circuitFile = circuitFile;
    this.tripThreshold = tripThreshold;
    this.log = log;
    this.consecutiveFailures = 0;
    // 单槽 lastFailureKey 只能挡住「与上一次失败同 key」：两个 causal turn 交替
    // durable 重试时（A 败、B 败、A 重试又败），A 的重试会被第二次计数，违反
    // 「同一 causal turn 的重试只计一次」。改用集合，recordSuccess/跳闸时清空。
    this.failureKeys = new Set();
    this.offlineStreak = 0;
  }

  isTripped() {
    try {
      const state = JSON.parse(fs.readFileSync(this.circuitFile, 'utf8'));
      return state?.trippedAt ? true : undefined;
    } catch (error) {
      return error.code === 'ENOENT' ? false : undefined;
    }
  }

  // 因断网跳着闸时给那份记录，别的情形一律 null（读不出、旧格式都算别的原因）。
  networkTrip() {
    try {
      const state = JSON.parse(fs.readFileSync(this.circuitFile, 'utf8'));
      return state?.trippedAt && state.cause === 'network' ? state : null;
    } catch {
      return null;
    }
  }

  // 只合刚才看见的那一次：中间被人合过、又因别的原因跳了，就不动它。
  reset(trippedAt) {
    if (this.networkTrip()?.trippedAt !== trippedAt) return false;
    fs.unlinkSync(this.circuitFile);
    this.recordSuccess();
    return true;
  }

  recordSuccess() {
    this.consecutiveFailures = 0;
    this.failureKeys.clear();
    this.offlineStreak = 0;
  }

  recordFailure(reason, failureKey = null, { offline = false } = {}) {
    const key = failureKey === null || failureKey === undefined ? null : String(failureKey);
    if (key && this.failureKeys.has(key)) {
      this.log(`[circuit] 同一 causal turn 重试失败，不重复累计：${key}`);
      return false;
    }
    if (key) this.failureKeys.add(key);
    this.consecutiveFailures += 1;
    this.offlineStreak = offline ? this.offlineStreak + 1 : 0;
    if (this.consecutiveFailures >= this.tripThreshold && !this.isTripped()) {
      this._trip(reason);
      return true;
    }
    return false;
  }

  _trip(reason) {
    const state = {
      trippedAt: new Date().toISOString(),
      reason: String(reason || '未知原因'),
      consecutiveFailures: this.consecutiveFailures,
      cause: this.offlineStreak >= Math.min(OFFLINE_STREAK, this.tripThreshold) ? 'network' : 'other',
    };
    fs.writeFileSync(this.circuitFile, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(this.circuitFile, 0o600);
    this.log(`[circuit] 跳闸：连续失败 ${this.consecutiveFailures} 次${state.cause === 'network' ? '，断网，网通了自己合上' : ''}`);
    // 跳闸后 ask 直接抛 circuitOpen，不会再有成功调用来清零；
    // 恢复方式是删 .circuit-state、不重启 daemon，旧计数若留在内存里，清闸后一次瞬时
    // 失败就会立刻再跳闸。计数已经记进 state 文件，这里清零让清闸后从头数。
    this.recordSuccess();
  }
}

module.exports = { CircuitBreaker };

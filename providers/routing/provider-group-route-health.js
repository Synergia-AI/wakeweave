// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { isRetryableProviderError, isProviderTimeoutError } = require('../openai-compatible/provider-error-classification.js');

// L03复用既有“群链全挂后冷却5分钟”的时长，不新增配置或默认值；区别只在于
// 记住本批已经证实慢/抖的具体站或路由，让下一批先走尚未失败的既有候选。
const GROUP_ROUTE_COOLDOWN_MS = 5 * 60 * 1000;

// One owner for the cooldown namespace, the recovery timer, and the last
// actually recovered route. Both normal group requests and heartbeat fallback
// use this same instance; provider probing itself stays at the transport edge.
class GroupRouteHealth {
  #io;
  #cooldowns = new Map();
  #timer = null;
  #running = false;
  #downUntil;
  #delayMs;
  #recoveredAt = 0;

  constructor(io) {
    this.#io = io;
    this.#delayMs = io.probeIntervalMs();
  }

  get downUntil() { return this.#downUntil; }
  get probeDelayMs() { return this.#delayMs; }
  get hasScheduledProbe() { return Boolean(this.#timer); }

  describe() {
    return {
      groupCoolingDownUntil: this.#downUntil || null,
      groupRouteCooldowns: [...this.#cooldowns.entries()]
        .filter(([, until]) => Number(until) > Date.now())
        .map(([route, until]) => ({ route, until })),
    };
  }

  resetCooldowns() {
    this.#downUntil = null;
    this.#cooldowns.clear();
  }

  cancelProbe() {
    clearTimeout(this.#timer);
    // Maintenance must leave the scheduler able to queue the next probe.
    this.#timer = null;
  }

  exhaust(error, note) {
    const now = Date.now();
    const falseRecovery = this.#recoveredAt
      && now - this.#recoveredAt < GROUP_ROUTE_COOLDOWN_MS;
    this.#delayMs = falseRecovery
      ? Math.min(this.#delayMs * 2, GROUP_ROUTE_COOLDOWN_MS)
      : this.#io.probeIntervalMs();
    this.#recoveredAt = 0;
    const probeNote = this.#io.probeIntervalMs()
      ? `，每 ${Math.round(this.#delayMs / 1000)} 秒试一次群聊链，通了就回`
      : '';
    this.#io.log(`[provider] 群聊降级链全部失败，回退主模型链（最长 5 分钟${probeNote}）：${diagnosticError(error)}`);
    this.#downUntil = now + GROUP_ROUTE_COOLDOWN_MS;
    note?.('group-chain-exhausted', { until: this.#downUntil });
    this.scheduleRecovery();
  }

  #keys(spec) {
    const route = String(spec || '').trim();
    const crossStation = this.#io.resolve(route);
    const provider = crossStation?.provider || this.#io.head() || null;
    const station = String(provider?.stationKey || provider?.name || 'main').trim().toLowerCase();
    return {
      route: `route:${route}`,
      station: `station:${station}`,
    };
  }

  #activeUntil(key, now = Date.now()) {
    const store = this.#cooldowns;
    const until = Number(store.get(key) || 0);
    if (until > now) return until;
    if (until) store.delete(key);
    return 0;
  }

  coolingUntil(spec, now = Date.now()) {
    const keys = this.#keys(spec);
    return this.#activeUntil(keys.station, now)
      || this.#activeUntil(keys.route, now)
      || 0;
  }

  select(preferred, now = Date.now(), avoid = null, onDecision = null) {
    const first = String(preferred || '').trim();
    if (!first) return null;
    const routes = [...new Set([first, ...this.#io.chain()].filter(Boolean))];
    // 群合同返工原来一直回到出坏稿的那条路由上重试（wanwanzhou 连续 3 次）。
    // 返工时先跳过刚出坏稿的那条；链上没有别的可用路由，才照旧用它。
    const sameAsAvoid = route => {
      if (!avoid?.model) return false;
      const resolved = this.#io.resolve(route);
      return Boolean(resolved) && resolved.model === avoid.model
        && [resolved.provider.name, resolved.provider.stationKey].filter(Boolean).includes(avoid.station);
    };
    let fallback = null;
    for (const route of routes) {
      const coolingUntil = this.coolingUntil(route, now);
      if (coolingUntil) {
        this.#io.log(`[provider] 群聊路由仍在既有冷却期，跳过 ${route}（until=${coolingUntil}）`);
        onDecision?.('cooldown-skip', { route, until: coolingUntil });
        continue;
      }
      if (sameAsAvoid(route)) { fallback ??= route; continue; }
      if (fallback) {
        this.#io.log(`[provider] 群合同返工换路由：${fallback} 刚出过不合格稿，这次用 ${route}`);
        onDecision?.('repair-avoid-route', { route: fallback, next: route });
      }
      return route;
    }
    return fallback;
  }

  rememberFailure(spec, error, now = Date.now()) {
    if (!spec || !error?.providerFailure || !isRetryableProviderError(error)) return false;
    const keys = this.#keys(spec);
    const stationWide = isProviderTimeoutError(error);
    const key = stationWide ? keys.station : keys.route;
    const until = now + GROUP_ROUTE_COOLDOWN_MS;
    this.#cooldowns.set(key, until);
    this.#io.log(
      `[provider] 群聊${stationWide ? '站点' : '路由'}失败进入既有5分钟冷却 `
      + `key=${key} until=${until}`,
    );
    return true;
  }

  routes() {
    return [...new Set([this.#io.primary(), ...this.#io.chain()].filter(Boolean))];
  }

  // 群请求眼下会不会被送去主链：整链冷却期内，或者链上每一环都在冷却。
  needsRecovery(now = Date.now()) {
    if (!this.#io.primary()) return false;
    if (this.#downUntil && now < this.#downUntil) return true;
    return this.routes().every((route) => this.coolingUntil(route, now));
  }

  scheduleRecovery() {
    if (!this.#io.probeIntervalMs() || this.#timer || this.#running) return;
    if (this.#io.closed() || this.#io.paused() || !this.needsRecovery()) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.runProbe().catch((error) => {
        this.#io.log(`[provider] 群聊恢复试探出错：${diagnosticError(error)}`);
      });
    }, this.#delayMs || this.#io.probeIntervalMs());
    this.#timer.unref?.();
  }

  // 按群聊链的顺序挨个试，第一个通的就解除整链冷却和它自己的冷却；都不通就隔一段再来，
  // 直到 5 分钟上限自然到期。试探只发一句短话，不带群里的对话。
  async runProbe() {
    this.#running = true;
    try {
      for (const route of this.routes()) {
        if (this.#io.closed() || this.#io.paused() || !this.needsRecovery()) return;
        const result = await this.#io.probe(route, 'group-recovery-probe');
        if (this.#io.closed() || !this.needsRecovery()) return;
        if (result?.ok) {
          this.#downUntil = null;
          this.clearFailure(route);
          this.#recoveredAt = Date.now();
          this.#io.log(`[provider] 群聊恢复试探：${route} 通了，下一批群消息回到群聊链`);
          return;
        }
        this.#io.log(`[provider] 群聊恢复试探：${route} 还不通：${result?.error || '未知错误'}`);
      }
    } finally {
      this.#running = false;
    }
    this.scheduleRecovery();
  }

  clearFailure(spec) {
    if (!spec) return;
    const keys = this.#keys(spec);
    const store = this.#cooldowns;
    store.delete(keys.route);
    store.delete(keys.station);
  }
}

module.exports = { GroupRouteHealth };

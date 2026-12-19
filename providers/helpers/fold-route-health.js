// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// Route slot cooldown is separate from endpoint circuit health: a configured
// alias's successive failures don't rewrite the dedicated endpoint's tally.
class FoldRouteHealth {
  #endpointFailures = 0;
  #endpointDisabledUntil = 0;
  #tierFailures = new Map();
  #tierCooldownUntil = new Map();
  #config;

  constructor(config) {
    this.#config = config;
  }

  endpointStatus() {
    return { failures: this.#endpointFailures, disabledUntil: this.#endpointDisabledUntil };
  }

  endpointIsCooling() {
    if (!this.#config.endpoint()) return false;
    const until = this.#endpointDisabledUntil;
    if (until > 0 && Date.now() >= until) {
      this.markEndpointHealthy();
      this.#config.log('[provider] 折叠专用端点冷却结束，恢复一次探测');
      return false;
    }
    return Date.now() < until;
  }

  markEndpointHealthy() {
    this.#endpointFailures = 0;
    this.#endpointDisabledUntil = 0;
  }

  markEndpointFailed(nextStep) {
    this.#endpointFailures += 1;
    if (!(this.#endpointFailures >= this.#config.endpointThreshold())) return;
    const ms = this.#config.endpointCooldownMs();
    this.#endpointDisabledUntil = Date.now() + ms;
    this.#config.log(
      `[provider] 折叠专用端点连续失败 ${this.#endpointFailures} 次，`
      + `冷却 ${Math.round(ms / 60000)} 分钟；${nextStep}`,
    );
  }

  tierStatus(spec) {
    return { failures: this.#tierFailures.get(spec), disabledUntil: this.#tierCooldownUntil.get(spec) };
  }

  tierIsCooling(spec) {
    const until = Number(this.#tierCooldownUntil.get(spec) || 0);
    if (!until) return false;
    if (Date.now() < until) return true;
    this.#tierCooldownUntil.delete(spec);
    // 半开单次探测：不把失败数清零，仅放行 1 次；再失败立即回冷却，避免每 10 分钟连撞满轮。
    this.#tierFailures.set(spec, Math.max(0, this.#config.tierThreshold() - 1));
    this.#config.log(`[provider] 折叠链档位 ${spec} 冷却结束，放行一次探测`);
    return false;
  }

  markTierFailed(spec) {
    const next = (this.#tierFailures.get(spec) || 0) + 1;
    this.#tierFailures.set(spec, next);
    if (next >= this.#config.tierThreshold() && !this.#tierCooldownUntil.get(spec)) {
      const ms = this.#config.tierCooldownMs();
      this.#tierCooldownUntil.set(spec, Date.now() + ms);
      this.#config.log(
        `[provider] 折叠链档位 ${spec} 连败 ${next} 次，冷却 `
        + `${Math.round(ms / 60000)} 分钟，期间跳过`,
      );
    }
  }

  markTierSucceeded(spec) {
    if (this.#tierFailures.get(spec)) this.#tierFailures.set(spec, 0);
    this.#tierCooldownUntil.delete(spec);
  }
}

module.exports = { FoldRouteHealth };

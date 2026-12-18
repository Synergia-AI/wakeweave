// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 固定对照：以下选链函数和四个客户端方法来自兼容基线，两侧不共享被测逻辑。
function parseStationModel(spec) {
  const match = String(spec || '').trim().match(/^([A-Za-z][\w-]*)\s*:\s*(.+)$/);
  if (!match) return null;
  const model = match[2].trim();
  return model ? { station: match[1].toLowerCase(), model } : null;
}

// A prefix only names a cross-station route if the station is registered.
// Otherwise the caller keeps the literal model on its own provider chain.
function resolveCrossStation(spec, registry) {
  const route = parseStationModel(spec);
  if (!route) return null;
  const provider = registry.get(route.station);
  return provider ? { provider, model: route.model } : null;
}

function modelChange(target, model, providers, resolve) {
  const value = String(model || '').trim() || null;
  if (target === 'group') return { receipt: { target, model: value } };
  if (!value) throw new Error('主模型不能为空');
  const route = resolve(value);
  if (!route) return { receipt: { target: 'main', model: value } };

  // Move only the first matching route to the front. Other configured
  // backup models for the same station are still distinct backup slots.
  const station = String(route.provider.name).toLowerCase();
  const head = { ...route.provider, model: route.model };
  const rest = [...providers];
  const replaceAt = rest.findIndex(provider => String(provider.stationKey || provider.name).toLowerCase() === station);
  if (replaceAt >= 0) rest.splice(replaceAt, 1);
  const changed = [head, ...rest];
  return { providers: changed, receipt: { target: 'main', model: head.model, station, chain: changed.map(p => p.name) } };
}

function shouldReturnToPrimary(index, until) {
  return index !== 0 && (!until || Date.now() >= until);
}

function providerIndices(providers, active, disabledProviderNames) {
  const disabled = disabledProviderNames instanceof Set ? disabledProviderNames
    : new Set((Array.isArray(disabledProviderNames) ? disabledProviderNames : [])
      .map(name => String(name).trim().toLowerCase()));
  return providers.map((_, offset) => (active + offset) % providers.length)
    .filter(index => !disabled.has(String(providers[index]?.name || '').toLowerCase()));
}

class ReferenceClient {
  // 热切换模型：main 改渠道链头（备选链保留），group 改群聊分路
  // 模型（空值=关闭分路）。只改内存态——config 持久化由 bridge 侧负责，两边一致。
  setModel(target, model) {
    const { receipt, providers } = modelChange(target, model, this.providers, value => this._resolveCrossStation(value));
    if (target === 'group') {
      this.groupModel = receipt.model;
      this.groupRouteHealth.resetCooldowns();
      return receipt;
    }
    if (providers) {
      this.providers = providers;
      // Reordering the chain invalidates the sticky index into the old chain.
      this.activeProviderIndex = 0;
      this.activeProviderStickyUntil = 0;
    } else {
      this.providers[0].model = receipt.model;
    }
    this.model = receipt.model;
    return receipt;
  }

  _providerOrder({ disabledProviderNames = null } = {}) {
    // 粘滞过期就回到首选：故障期间留在备选避免每次都撞坏渠道，恢复后必须自己
    // 走回来。没有这一步，一次瞬时 fetch failed 就能把角色永久换成另一个池的
    // 模型实例——回复照常产出、日志全绿，只有说话的人变了，极难发现。
    if (shouldReturnToPrimary(this.activeProviderIndex, this.activeProviderStickyUntil)) {
      this.log(
        `[provider] 备选渠道粘滞期结束，下一轮回到首选 ${this.providers[0]?.name || 'primary'}`
        + `（${this.providers[0]?.model || ''}）`,
      );
      this.activeProviderIndex = 0;
      this.activeProviderStickyUntil = 0;
    }
    return providerIndices(this.providers, this.activeProviderIndex, disabledProviderNames);
  }

  _markActiveProvider(index) {
    this.activeProviderIndex = index;
    // 首选不需要粘滞；只有落到备选时才开始计时。
    this.activeProviderStickyUntil = index === 0 ? 0 : Date.now() + this.providerStickyMs;
  }

  // 解析 "站名:模型名"。命中注册表才算跨站；否则返回 null = 按老路走主链。
  // 分号后允许有空格，模型名本身可以带空格和方括号。
  _resolveCrossStation(spec) {
    return resolveCrossStation(spec, this.providerRegistry);
  }
}

module.exports = { ReferenceClient };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { modelChange, providerIndices, resolveCrossStation, shouldReturnToPrimary } = require('./provider-route-selection.js');

class ActiveProviderState {
  #client;

  constructor(client) {
    this.#client = client;
    this.index = 0;
    this.stickyUntil = 0;
  }

  // 热切换模型：main 改渠道链头（备选链保留），group 改群聊分路
  // 模型（空值=关闭分路）。只改内存态——config 持久化由 bridge 侧负责，两边一致。
  setModel(target, model) {
    const { receipt, providers } = modelChange(target, model, this.#client.providers, value => this.#client._resolveCrossStation(value));
    if (target === 'group') {
      this.#client.groupModel = receipt.model;
      this.#client.groupRouteHealth.resetCooldowns();
      return receipt;
    }
    if (providers) {
      this.#client.providers = providers;
      // Reordering the chain invalidates the sticky index into the old chain.
      this.index = 0;
      this.stickyUntil = 0;
    } else {
      this.#client.providers[0].model = receipt.model;
    }
    this.#client.model = receipt.model;
    return receipt;
  }

  order(disabledProviderNames) {
    // 粘滞过期就回到首选：故障期间留在备选避免每次都撞坏渠道，恢复后必须自己
    // 走回来。没有这一步，一次瞬时 fetch failed 就能把角色永久换成另一个池的
    // 模型实例——回复照常产出、日志全绿，只有说话的人变了，极难发现。
    if (shouldReturnToPrimary(this.index, this.stickyUntil)) {
      this.#client.log(
        `[provider] 备选渠道粘滞期结束，下一轮回到首选 ${this.#client.providers[0]?.name || 'primary'}`
        + `（${this.#client.providers[0]?.model || ''}）`,
      );
      this.index = 0;
      this.stickyUntil = 0;
    }
    return providerIndices(this.#client.providers, this.index, disabledProviderNames);
  }

  markActive(index) {
    this.index = index;
    // 首选不需要粘滞；只有落到备选时才开始计时。
    this.stickyUntil = index === 0 ? 0 : Date.now() + this.#client.providerStickyMs;
  }

  // 解析 "站名:模型名"。命中注册表才算跨站；否则返回 null = 按老路走主链。
  // 分号后允许有空格，模型名本身可以带空格和方括号。
  resolveCrossStation(spec) {
    return resolveCrossStation(spec, this.#client.providerRegistry);
  }
}

// 有些诊断直接借用原型方法，第一次调用时才有活动站实例。
function activeProviderStateFor(client) {
  return client.activeProviderState ??= new ActiveProviderState(client);
}

module.exports = { activeProviderStateFor };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');

/*
 * agy-model-gate.js —— 选中的 agy 模型：生效的是哪个、agy 报上来的可用列表、「此刻不可用」的退避与通知
 * （从 agy-main-executor.js 拆出，行为不变）
 *
 * 状态（只放内存）：availableModels、availableModelsAt、modelUnavail（{ modelId, since, retryAt, failures, lastError, notified }）。
 *   执行器上同名字段是转发到这里的读写口。
 * 依赖：config、now()、log()、notify()、onRecovered()（模型回来了：换窗的退避清零，归 agy-reseed.js）；
 *   可选 onAvailable(list)、onUnavailable(modelId)（多号自动换号：把可用列表记到现役号名下、选中的模型此刻不可用时问号池要不要换号）。
 * 不替用户换模型。
 */

/** 实际生效的模型：用户用 /model 选过的优先，没选过用配置默认。 */
function selectedModelId(state, config) {
  const chosen = state && state.modelId;
  return chosen && config.models.includes(chosen) ? chosen : config.modelId;
}

function modelSource(state, config) {
  const chosen = state && state.modelId;
  return chosen && config.models.includes(chosen) ? 'state' : 'config';
}

function isModelUnavailableError(error) {
  return Boolean(error && (error.code === 'AGY_MODEL_UNAVAILABLE' || error.code === 'AGY_MODEL_SWITCH_UNSUPPORTED'));
}

class AgyModelGate {
  constructor({ config, now, log, notify, onRecovered, onAvailable = null, onUnavailable = null }) {
    this.config = config;
    this.now = now;
    this.log = log;
    this.notify = notify;
    this.onRecovered = onRecovered;
    this.onAvailable = onAvailable;
    this.onUnavailable = onUnavailable;
    // 最近报告的可用模型、所选模型不可用状态及探测会话只放在内存。
    this.availableModels = null;
    this.availableModelsAt = null;
    this.modelUnavail = null; // { modelId, since, retryAt, failures, lastError, notified }
    this.unavailableNotices = new WeakMap();
  }

  /** 按执行器接好依赖（都包成函数，用到时才读执行器的字段）。 */
  static forExecutor(ex) {
    return new AgyModelGate({
      config: ex.config,
      now: () => ex.now(),
      log: (message) => ex.log(message),
      notify: (text) => ex.notify(text),
      onRecovered: () => ex.reseeder.resetBackoff(),
      onAvailable: (list) => { if (ex.accounts) ex.accounts.noteModels(list); },
      onUnavailable: (modelId) => { if (ex.accounts) ex.accounts.onModelUnavailable(modelId); },
    });
  }

  // ── 阶段 2：可用模型与「选中的模型此刻不可用」──

  /** 记住 agy 会话报上来的可用模型列表。空列表不算（agy 没报，不等于一个都不能用）。 */
  noteAvailable(list) {
    if (!Array.isArray(list) || !list.length) return;
    this.availableModels = [...new Set(list.map(String))];
    this.availableModelsAt = this.now();
    if (this.onAvailable) this.onAvailable(this.availableModels.slice());
  }

  /** true / false / 'unknown'：按最近一次拿到的列表判断；没拿到过就是 unknown。 */
  availability(modelId) {
    if (!this.availableModels) return 'unknown';
    return this.availableModels.includes(modelId);
  }

  /** 选中的模型此刻在 agy 上不可用：这期间不试，过 retryAt 再试；从「可用」变成「不可用」时通知用户一次。不替人类换模型。 */
  markUnavailable(modelId, error, { silent = false } = {}) {
    const now = this.now();
    if (error && Array.isArray(error.availableModelIds)) this.noteAvailable(error.availableModelIds);
    const prev = this.modelUnavail && this.modelUnavail.modelId === modelId ? this.modelUnavail : null;
    const failures = prev ? prev.failures + 1 : 1;
    const delay = Math.min(this.config.modelRetryMaxMs, this.config.modelRetryBaseMs * (2 ** (failures - 1)));
    const unavailable = this.modelUnavail = Object.assign(prev ?? { notified: false }, {
      modelId,
      since: prev ? prev.since : now,
      retryAt: now + delay,
      failures,
      lastError: error ? `${error.code || 'error'}: ${diagnosticError(error)}` : null,
    });
    this.log(`选中的模型 ${modelId} 此刻在 agy 上不可用（第 ${failures} 次），${Math.round(delay / 1000)} 秒内不再试，这期间私聊走 API`);
    if (!unavailable.notified && !this.unavailableNotices.has(unavailable)) {
      const notice = { silent };
      this.unavailableNotices.set(unavailable, notice);
      if (!silent) {
        notice.text = requirePersonaSection('ui').agyModelUnavailable(requirePersonaSection('names'), modelId);
        void (async () => {
          const receipt = await this.notify(notice.text);
          await receipt?.durable;
          return receipt !== false;
        })().catch(() => false).then(saved => {
          if (saved) unavailable.notified = true;
          this.unavailableNotices.delete(unavailable);
        });
      }
    }
    if (this.onUnavailable) this.onUnavailable(modelId);
    return this.modelUnavail;
  }

  /** 选中的模型切成功了：如果之前标过不可用，清掉并说一次「回来了」。 */
  markAvailable(modelId) {
    const prev = this.modelUnavail;
    if (!prev || prev.modelId !== modelId) return;
    this.modelUnavail = null;
    this.onRecovered(); // 换窗的退避清零（归 agy-reseed.js）
    this.log(`选中的模型 ${modelId} 又能用了`);
    const notice = this.unavailableNotices.get(prev);
    if (prev.notified || notice) void this.notify(requirePersonaSection('ui').agyModelRecovered(requirePersonaSection('names'), modelId));
  }

  /** 这一轮该不该因为「选中的模型不可用」直接走 API（还没到下一次试的时间）。 */
  blocked(currentModelId) {
    const u = this.modelUnavail;
    return Boolean(u && u.modelId === currentModelId && u.retryAt > this.now());
  }

  blockedDetail() {
    const u = this.modelUnavail;
    return u ? `（选中的模型 ${u.modelId} 此刻不可用，${new Date(u.retryAt).toISOString()} 之后再试）` : '（选中的模型此刻不可用）';
  }
}

module.exports = { AgyModelGate, selectedModelId, modelSource, isModelUnavailableError };

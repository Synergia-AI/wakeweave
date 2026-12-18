// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/*
 * agy-window-limits.js —— 换窗软线、硬线和 agy 自动压缩线（从 agy-main-executor.js 拆出，行为不变）
 *
 * 输入：规范化后的配置、agy 最近报上来的窗口大小（lastContextSize）、模型名、状态里记的已用量。
 * 输出：{ line, soft, hard } 和观察面里的窗口水位。纯函数，没有状态（lastContextSize 归执行器）。
 */

/** agy 对这个模型的自动压缩线（实测表，见 DEFAULTS.compactLines 的注释）。 */
function compactLine(config, modelId) {
  const id = String(modelId || '');
  for (const rule of config.compactLines) if (id.includes(rule.match)) return rule.line;
  return config.compactLineDefault;
}

/** 这个模型下的换窗线：软线（空闲时换）和硬线（必换）都压在压缩线以下留余量。 */
function windowLimits(config, lastContextSize, modelId) {
  const size = (Number.isFinite(Number(lastContextSize)) && lastContextSize ? Number(lastContextSize) : null) || config.contextSizeHint;
  const line = compactLine(config, modelId);
  const soft = Math.max(1, Math.min(config.softLimit, line - config.compactSoftMargin));
  const hard = Math.max(soft, Math.min(Math.floor(size * config.hardRatio), line - config.compactHardMargin));
  return { line, soft, hard };
}

/** 这扇窗的水位：已用、窗口大小、离软线（空闲换窗）和硬线（必换）还有多远。 */
function describeWindow({ state, lastContextSize, config, limits }) {
  const used = Number.isFinite(Number(state.lastContextUsed)) && state.lastContextUsed !== null
    ? Number(state.lastContextUsed) : null;
  const reported = Number.isFinite(Number(lastContextSize)) && lastContextSize ? Number(lastContextSize) : null;
  const size = reported || config.contextSizeHint;
  const hardLimit = limits.hard;
  return {
    used,
    size,
    sizeIsHint: !reported,
    softLimit: limits.soft,
    hardLimit,
    compactLine: limits.line,
    toSoft: used === null ? null : limits.soft - used,
    toHard: used === null ? null : hardLimit - used,
    usedRatio: used === null ? null : Math.round((used / size) * 10000) / 10000,
    sessionId: state.sessionId,
    lastReseedAt: state.lastReseedAt,
  };
}

module.exports = { compactLine, windowLimits, describeWindow };

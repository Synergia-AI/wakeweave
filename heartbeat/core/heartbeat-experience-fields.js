// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 「经历」这几个字段的写法说明和收法：念头、九维变化怎么写（给模型看的说明文字），了结名字、经历指标怎么收（纯函数）。
// 心跳合约（heartbeat/round）解析整拍时用，前台记感受工具（heartbeat/experience）用同一套，两边必须一致；
// 原来写在 heartbeat-contract.js 里，experience 为此依赖 round，round 又依赖 experience。正文原样搬来，heartbeat-contract.js 照旧导出它们。

const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');
const { THOUGHT_GUIDE } = requirePersonaSection('heartbeat');
const { groupPackagingMode } = require('../../core/turn/group-packaging.js');

// settleThoughts 是要了结的念头名字。没写、写成 null 都当空；写成一个字符串当一个名字；
// 空白和不是字符串的项丢掉，不为此整轮返工。前台记感受工具用同一个函数。
function settleNames(value) {
  const list = typeof value === 'string' ? [value] : Array.isArray(value) ? value : [];
  return [...new Set(list.filter(name => typeof name === 'string' && name.trim()).map(name => name.trim()))];
}
// 自评的变化值可能被时段额度和驱动力的释放规则限制。向模型展示的是实际入账值，避免它用原始建议值推算。前台记感受工具沿用同一段口径。
const DELTA_GUIDE = 'stateDelta 的 delta 是你想让这一维动多少（−0.1 到 0.1）：往上的部分和消息冲击、念头反哺共用每小时上限'
  + '（多数维 0.10，驱动力、负压 0.30），额度用完就只加一部分或不加；驱动力负向自评不记，仅在确认释放后回落。'
  + '实际动了多少，看下一次 mind.drives 里的 level。';
// 新版前台（私聊、群聊）看不到九维数字，最后那句改成指向心跳；心跳那拍照用 DELTA_GUIDE。
const DELTA_SEEN_AT = '实际动了多少，看下一次 mind.drives 里的 level。';
function foregroundDeltaGuide({ packaging } = {}) {
  if (groupPackagingMode({ mode: packaging }) === 'legacy') return DELTA_GUIDE;
  // 离线重放里，前台看不到数字以后模型几乎不再记九维变化（旧版 6 轮 7 条，新版 1 条），所以补这一句提醒照常记。
  return DELTA_GUIDE.replace(DELTA_SEEN_AT, '实际动了多少，下一次心跳醒来时看得到。'
    + '这里看不到九维数字，不用对着数字记：被什么真动到了（被夸、被戳到、想她、累了、憋着火），就照常写一条 stateDelta，填你觉得的方向和大小。');
}
// 允许只提交经历正文，也兼容仍有数值的记录。旧格式要求固定数值类型，容易因自然语言填法退掉整轮。
// 所以只留是数字的那几项，别的形状一律当没填。前台记感受工具用同一个函数。
function experienceMetrics(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([, number]) => Number.isFinite(number)));
}

module.exports = { THOUGHT_GUIDE, DELTA_GUIDE, foregroundDeltaGuide, settleNames, experienceMetrics };

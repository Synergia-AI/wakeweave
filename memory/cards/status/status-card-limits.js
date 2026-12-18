// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const SCHEMA_VERSION = 1;
// 24h 滚动窗（睡眠事件链的可见范围；滚出的事件留在 log 里，不删）
const ROLLING_WINDOW_MS = 24 * 60 * 60 * 1000;
// 身体栏按最后一次证据更新时间滚动二十四小时，到期撤出展示，避免过期症状一直挂在当前状态。履历继续保留。
const SYMPTOM_STALE_MS = 24 * 60 * 60 * 1000;
// 活动栏超过该时长未更新，展示时标「当前未知」（洞1：活动变化比症状快，阈值更短）
const ACTIVITY_STALE_MS = 6 * 60 * 60 * 1000;
// 一条消息最多产出的事实数（洞3）
const MAX_PROPOSALS_PER_MESSAGE = 3;
// Keep the existing nine-fact ceiling; at most three messages can each supply three facts.
const MAX_STATUS_BATCH_MESSAGES = 3;

// 进食独立记录，避免单值活动被后续活动覆盖或挤掉食物信息。
const VALID_FIELDS = new Set(['sleep', 'body', 'activity', 'meal']);
// 吃的栏同样 24h 滚动
const MEAL_WINDOW_MS = 24 * 60 * 60 * 1000;
// active_after_sleep = 睡后首次可证实活动（由确定性代码推导，不是用户的原话）
const VALID_SLEEP_TYPES = new Set(['fell_asleep', 'woke_up', 'active_after_sleep']);
// 睡眠段以入睡后首条经长静默隔开的用户消息闭合。静默本身只计时，不足以断言睡眠。
// 靠得近的连续消息仍可能是入睡过程。按前后消息间隔判断，避免固定分钟宽限把睡前消息误判成醒来。
// 判据仍是纯布尔（间隔 > 阈值），不看内容、不走模型。
const SLEEP_SILENCE_MIN_MS = 30 * 60 * 1000;
const VALID_ACTIONS = new Set(['add', 'clear']);
const VALID_CONTEXTS = new Set(['reality', 'in_scene', 'uncertain']);

module.exports = { SCHEMA_VERSION, ROLLING_WINDOW_MS, SYMPTOM_STALE_MS, ACTIVITY_STALE_MS,
  MAX_PROPOSALS_PER_MESSAGE, MAX_STATUS_BATCH_MESSAGES, VALID_FIELDS, MEAL_WINDOW_MS, VALID_SLEEP_TYPES,
  SLEEP_SILENCE_MIN_MS, VALID_ACTIONS, VALID_CONTEXTS };

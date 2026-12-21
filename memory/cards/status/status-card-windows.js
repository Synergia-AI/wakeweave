// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { MEAL_WINDOW_MS, ROLLING_WINDOW_MS, SYMPTOM_STALE_MS } = require('./status-card-limits');

function rollMealWindow(card, nowMs) {
  const cutoff = new Date(nowMs - MEAL_WINDOW_MS).toISOString();
  card.meals = (card.meals || []).filter((meal) => String(meal.saidAt || '') >= cutoff)
    .sort((a, b) => String(a.whenAt || a.saidAt).localeCompare(String(b.whenAt || b.saidAt)));
}

function visibleMeals(card, nowMs) {
  const cutoff = new Date(nowMs - MEAL_WINDOW_MS).toISOString();
  return (card.meals || []).filter((meal) => String(meal.saidAt || '') >= cutoff);
}

function beijingHour(iso) {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? (Math.floor(ms / 3600000) + 8) % 24 : -1;
}

// 同一时刻的事件：醒/活跃排在入睡前面（「再睡一会儿」那条消息既闭合前一段又开启新一段，
// 推导的 active_after_sleep 与人类亲口的 fell_asleep 共享一个 at）
const SLEEP_TYPE_ORDER = { active_after_sleep: 0, woke_up: 0, fell_asleep: 1 };
// 按换算出的真实时刻 whenAt 排列，避免按同一句里出现的先后排错，
// 入睡和醒来共用同一个消息时刻，只按 at 排会把醒来排到入睡前面、配不成一段
function sortSleepEvents(events) {
  return events.sort((a, b) => String(a.whenAt || a.at).localeCompare(String(b.whenAt || b.at))
    || (SLEEP_TYPE_ORDER[a.type] ?? 2) - (SLEEP_TYPE_ORDER[b.type] ?? 2));
}

// 24h 滚动：存储层裁剪（log 里永远有）；渲染层再按 now 过滤一次——人类一整天没说话时
// 即使卡片未重新写盘，可见范围也要随当前时刻滚动。
function rollSleepWindow(card, nowMs) {
  sortSleepEvents(card.sleepEvents);
  const cutoff = new Date(nowMs - ROLLING_WINDOW_MS).toISOString();
  card.sleepEvents = card.sleepEvents.filter((e) => String(e.at) >= cutoff);
}

function symptomLastTouchedAt(s) {
  return String(s.resolved?.at && s.resolved.at > (s.saidAt || '') ? s.resolved.at : (s.saidAt || ''));
}

function rollSymptomWindow(card, nowMs) {
  const cutoff = new Date(nowMs - SYMPTOM_STALE_MS).toISOString();
  card.symptoms = card.symptoms.filter((s) => symptomLastTouchedAt(s) >= cutoff);
}

function visibleSleepEvents(card, nowMs) {
  const cutoff = new Date(nowMs - ROLLING_WINDOW_MS).toISOString();
  return sortSleepEvents([...(card.sleepEvents || [])]).filter((e) => String(e.at) >= cutoff);
}

function visibleSymptoms(card, nowMs) {
  const cutoff = new Date(nowMs - SYMPTOM_STALE_MS).toISOString();
  return (card.symptoms || []).filter((s) => symptomLastTouchedAt(s) >= cutoff);
}

module.exports = { rollMealWindow, visibleMeals, beijingHour, SLEEP_TYPE_ORDER, rollSleepWindow,
  rollSymptomWindow, visibleSleepEvents, visibleSymptoms };

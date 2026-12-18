// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { createHash } = require('node:crypto');
const { SCHEMA_VERSION, ROLLING_WINDOW_MS } = require('./status-card-limits');
const { MEAL_PLACEHOLDER } = require('./status-card-evidence');
const { isSaidNow, resolveWhenAt, hourOfWhen } = require('./status-card-time');
const { rollMealWindow, beijingHour, rollSleepWindow,
  rollSymptomWindow } = require('./status-card-windows');

// Durable replay identity uses the original source and exact proposal semantics, not the model's key order.
function factReplayKey(fact) {
  const ordered = (value) => Array.isArray(value) ? value.map(ordered)
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, ordered(value[key])])) : value;
  return createHash('sha256').update(JSON.stringify(ordered({
    field: fact.field, action: fact.action, value: fact.value,
    ...(fact.sourceId ? { sourceId: fact.sourceId } : { quote: fact.quote }),
    msgAt: fact.msgAt ?? null, chatId: fact.chatId == null ? null : String(fact.chatId),
  }))).digest('hex');
}

// ── 存储 ────────────────────────────────────────────────────────────────────
function emptyCard() {
  return {
    schemaVersion: SCHEMA_VERSION,
    // 睡眠：24h 滚动事件链（升序）。起点未知不补——渲染时如实写。
    sleepEvents: [],
    // 身体：活动中的症状条目（带稳定 id，洞2 的精确撤销靠它）
    symptoms: [],
    symptomSeq: 0,
    // 活动：单值
    activity: null,
    // 吃：24h 滚动列表
    meals: [],
    // 静默：最后活跃时刻（主人任意一条消息，与粗筛无关）
    lastActiveAt: null,
    ownerActivityTimes: [],
    updatedAt: null,
    snapshotVersion: 0,
  };
}

// 纯变换：applyFact 与损坏重放共用（洞4）。返回 {applied, reason}。
function mutateCard(card, { field, action, value, quote, msgAt, chatId, commitId }, nowMs) {
  // ref = 履历里那条 fact_applied 的 commitId 前 8 位。卡面只放结论和这个编号，原话留在
  // 状态履历保留原句，可通过 search_memory 按编号追溯。
  const ref = { quote, chatId: chatId == null ? null : String(chatId), ...(commitId ? { ref: String(commitId).slice(0, 8) } : {}) };
  if (field === 'meal') {
    if (!Array.isArray(card.meals)) card.meals = [];
    const food = String(value.food).trim();
    if (card.meals.some((m) => m.food === food && String(m.saidAt) === String(msgAt))) {
      return { applied: false, reason: 'meal_duplicate_replay' };
    }
    if (MEAL_PLACEHOLDER.test(food) && card.meals.some((m) => String(m.saidAt) === String(msgAt))) {
      return { applied: false, reason: 'meal_placeholder_duplicate' };
    }
    const when = isSaidNow(value.when) ? '' : String(value.when).trim();
    const resolved = when ? resolveWhenAt(when, msgAt) : null;
    card.meals.push({
      food,
      saidAt: msgAt || null,
      ...(when ? { when } : {}),
      ...(resolved ? { whenAt: resolved.iso, approx: resolved.approx } : {}),
      ...ref,
    });
    rollMealWindow(card, nowMs);
    return { applied: true };
  }
  if (field === 'sleep') {
    // 持久收件档重放可能把同一消息再次写入 spool。用相同的 type、at 和 quote 识别已入账事实。
    const duplicate = card.sleepEvents.some(
      (e) => e.type === value.type && String(e.at) === String(msgAt) && e.quote === quote,
    );
    if (duplicate) return { applied: false, reason: 'sleep_duplicate_replay' };
    // when 是用户所述事件时刻，at 是消息时刻。
    // 时长与展示优先用 when，排序与滚动窗仍按 at——消息时刻才是可证的锚。
    const when = isSaidNow(value.when) ? '' : String(value.when).trim();
    const isRetro = Boolean(when);
    // 用户明确给出钟点时换算到东八区，无法解析就保留为空。
    const resolved = isRetro ? resolveWhenAt(when, msgAt) : null;
    const whenFields = resolved ? { whenAt: resolved.iso, approx: resolved.approx } : {};
    // 同一消息中的同类事件只记一次。带明确钟点的证据更完整，优先保留。
    const sameMessage = card.sleepEvents.find(
      (e) => e.type === value.type && msgAt && String(e.saidAt || e.at) === String(msgAt),
    );
    if (sameMessage) {
      if (isRetro && !sameMessage.when) {
        Object.assign(sameMessage, { when, ...whenFields, quote, ...(ref.ref ? { ref: ref.ref } : {}) });
        return { applied: true, merged: true };
      }
      return { applied: false, reason: 'sleep_same_message' };
    }
    // 回顾陈述可能再次提到同一段睡眠。合并此前二十四小时内的有效记录，用户明说的时刻优先于程序推导。
    // 回顾入睡补上缺失时间，回顾醒来则将推导闭合升级为用户本人证据。
    if (isRetro && msgAt) {
      const msgMs = Date.parse(msgAt);
      const wantType = value.type === 'fell_asleep' ? 'fell_asleep' : (value.type === 'woke_up' ? 'active_after_sleep' : null);
      const hour = hourOfWhen(when);
      const candidates = [...card.sleepEvents].reverse().filter((e) => {
        const ms = Date.parse(e.at);
        return e.type === wantType && !e.when && Number.isFinite(ms) && ms < msgMs && msgMs - ms <= ROLLING_WINDOW_MS;
      });
      // 有明确钟点时按时刻匹配对应睡眠段，避免错归最近一段。没有明确钟点才尝试最近一段，
      const target = hour == null
        ? candidates[0]
        : candidates.find((e) => beijingHour(e.at) % 12 === hour);
      if (target) {
        const anchored = resolveWhenAt(when, msgAt, { anchorIso: target.at });
        const targetWhen = anchored ? { whenAt: anchored.iso, approx: anchored.approx } : {};
        Object.assign(target, {
          type: value.type, when, ...targetWhen, quote, saidAt: msgAt, chatId: ref.chatId,
          ...(ref.ref ? { ref: ref.ref } : {}),
          ...(target.type === 'active_after_sleep' ? { derivedAt: target.at } : {}),
        });
        rollSleepWindow(card, nowMs);
        return { applied: true, merged: true };
      }
    }
    card.sleepEvents.push({
      type: value.type,
      at: msgAt || null,
      ...(isRetro ? { when, ...whenFields } : {}),
      ...ref,
    });
    rollSleepWindow(card, nowMs);
    return { applied: true };
  }
  if (field === 'body') {
    if (action === 'clear') {
      // 撤销只认在案 id（提案 prompt 把在案清单喂给模型，它从里面选）。找不到就拒——
      // 错撤现实症状会直接影响当轮照料，留日志不足以弥补。
      const target = card.symptoms.find((s) => s.id === String(value.id) && !s.resolved);
      if (!target) return { applied: false, reason: 'clear_no_match' };
      // 在卡上标明好转并保留用户给出的原因，避免把相关症状当成彼此独立的状态。二十四小时后随滚动窗退出。
      target.resolved = {
        at: msgAt || null,
        quote,
        ...(value.because ? { because: String(value.because) } : {}),
        chatId: ref.chatId,
      };
      rollSymptomWindow(card, nowMs);
      return { applied: true };
    }
    const symptom = String(value.symptom).trim();
    // add：同名（双向包含）只更新那一条的时间与 quote，不重复堆条；
    // 多条同时命中视为语义含糊，保守起见全部保留并新增（宁可多显示，不悄悄合并）。
    const matches = card.symptoms.filter(
      (s) => !s.resolved && (s.symptom.includes(symptom) || symptom.includes(s.symptom)),
    );
    if (matches.length === 1) {
      card.symptoms = card.symptoms.filter((s) => s.id !== matches[0].id);
    }
    card.symptomSeq = Number(card.symptomSeq || 0) + 1;
    card.symptoms.push({ id: `sym-${card.symptomSeq}`, symptom, saidAt: msgAt || null, ...ref });
    rollSymptomWindow(card, nowMs);
    return { applied: true };
  }
  if (field === 'activity') {
    // 单值栏只许被更晚的消息覆盖——积压回放/乱序批里旧活动不许盖掉新活动
    if (card.activity?.saidAt && msgAt && String(msgAt) < String(card.activity.saidAt)) {
      return { applied: false, reason: 'activity_older_than_current' };
    }
    card.activity = { doing: String(value.doing).trim(), saidAt: msgAt || null, ...ref };
    return { applied: true };
  }
  return { applied: false, reason: `field_invalid:${field}` };
}

module.exports = { factReplayKey, emptyCard, mutateCard };

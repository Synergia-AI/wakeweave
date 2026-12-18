// SPDX-License-Identifier: AGPL-3.0-only
// 本文件的核心机制移植自 eggshell-memory（github.com/dankefox/eggshell-memory，AGPL-3.0-only）
// Copyright (c) 2026 蛋壳 & 墨安 — 窗口化取证、日期出处约束、默认拒绝选择门的设计与算法属于他们。
// 保留 SPDX 与移植来源署名，以便追溯上游授权。
'use strict';

// eggshell 三原则（原样继承）：
//   1. lexical overlap ranks windows, never admits a memory —— 词法重叠只排序，不决定准入
//   2. 取材由本地确定性函数做，模型只选编号——它碰不到拼装
//   3. 日期答案锁在真实出现过的日期集合内；竞争事件有一个无日期 → 返回空，
//      宁可空手不给可能错的「最新」

const WINDOW_CHARS = 400;
const STEP_CHARS = 350;

// 把正文切成有界证据窗口：先按句/换行切单元，短单元合并到 ≤WINDOW_CHARS，
// 超长单元按 WINDOW_CHARS 窗 / STEP_CHARS 步长重叠滑窗。窗口保留原文。
function evidenceWindows(text, { windowChars = WINDOW_CHARS, stepChars = STEP_CHARS } = {}) {
  const body = String(text || '');
  if (!body.trim()) return [];
  const units = body.split(/(?<=[。！？!?；\n])/).filter((unit) => unit.trim());
  const windows = [];
  let current = '';
  const flush = () => {
    if (current.trim()) windows.push(current);
    current = '';
  };
  for (const unit of units) {
    if (unit.length > windowChars) {
      flush();
      for (let start = 0; start < unit.length; start += stepChars) {
        windows.push(unit.slice(start, start + windowChars));
        if (start + windowChars >= unit.length) break;
      }
      continue;
    }
    if (current.length + unit.length > windowChars) flush();
    current += unit;
  }
  flush();
  return windows.map((windowText, index) => ({ index, text: windowText }));
}

// 查询分词：CJK 取 2-gram，拉丁/数字按词。只服务排序，绝不服务准入。
function queryTerms(query) {
  const text = String(query || '').toLowerCase();
  const terms = new Set();
  for (const word of text.match(/[a-z0-9]+/g) || []) if (word.length > 1) terms.add(word);
  const cjk = text.match(/[㐀-鿿]/g) || [];
  for (let i = 0; i < cjk.length - 1; i += 1) terms.add(cjk[i] + cjk[i + 1]);
  if (cjk.length === 1) terms.add(cjk[0]);
  return [...terms];
}

// 词法重叠计分排序（稳定：同分保持原窗口顺序）
function rankWindows(windows, query) {
  const terms = queryTerms(query);
  if (!terms.length) return [...windows];
  return windows
    .map((window, order) => {
      const lower = window.text.toLowerCase();
      let score = 0;
      for (const term of terms) if (lower.includes(term)) score += 1;
      return { window, order, score };
    })
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .map((entry) => entry.window);
}

// 一张事件卡有发生证据的日期集合；正文背景日期不算事件日期。
function datesOfEvent(event, { timezoneOffsetMinutes = 480 } = {}) {
  const dates = new Set();
  for (const dayKey of event?.dayKeys || []) dates.add(String(dayKey));
  // dayKeys 是事件实际发生的日期集合；正文提到的日期可能只是回忆或背景，
  // span 两端之间也可能有整日空档，都不能冒充发生日。
  if (dates.size) return [...dates].filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date)).sort();
  // span 存的是 UTC 时刻，直接切片会把东八区凌晨的事件算成前一天
  // 把事件时刻换算到用户的日界后再筛选，避免查询某天时漏掉 UTC 仍写作前一日的事件。
  // 会被这个多出来的日期误导。按 owner 时区换算后再取日期。
  for (const at of [event?.span?.startAt, event?.span?.endAt]) {
    if (!at) continue;
    const ms = Date.parse(String(at));
    if (!Number.isFinite(ms)) continue;
    dates.add(new Date(ms + timezoneOffsetMinutes * 60_000).toISOString().slice(0, 10));
  }
  if (!dates.size) {
    const idMatch = String(event?.eventId || '').match(/^EVT-(\d{4})(\d{2})(\d{2})-/);
    if (idMatch) dates.add(`${idMatch[1]}-${idMatch[2]}-${idMatch[3]}`);
  }
  return [...dates].filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date)).sort();
}

// 日期问题的答案空间：候选事件各自的日期集合。竞争事件里只要有一个拿不出
// 任何日期，整个回答空间为空（An undated competing event cannot establish
// which event was last —— eggshell 原注释精神）。
function dateOptions(events) {
  const perEvent = (events || []).map((event) => ({
    eventId: event.eventId,
    dates: datesOfEvent(event),
  }));
  if (perEvent.length > 1 && perEvent.some((entry) => !entry.dates.length)) return [];
  return perEvent;
}

// 默认拒绝的选择门：schema 键集精确、id 必须在合法集合、窗口 ≤2 且不越界。
// 任何不符直接抛 selector_invalid_*，绝不「尽力猜一个」。
function resolveSelection(selection, { validIds, windowCountFor }) {
  if (!selection || typeof selection !== 'object' || Array.isArray(selection)) {
    throw new Error('selector_invalid_shape: selection 必须是对象');
  }
  const keys = Object.keys(selection).sort();
  const allowed = ['select', 'windows'];
  if (!keys.every((key) => allowed.includes(key)) || !keys.includes('select')) {
    throw new Error(`selector_invalid_keys: 只允许 {select, windows?}，收到 {${keys.join(',')}}`);
  }
  const id = String(selection.select || '');
  if (!validIds.has(id)) {
    throw new Error(`selector_invalid_id: ${id || '(空)'} 不在本次候选集合内`);
  }
  let windows = null;
  if (selection.windows !== undefined) {
    if (!Array.isArray(selection.windows) || selection.windows.length < 1 || selection.windows.length > 2) {
      throw new Error('selector_invalid_windows: windows 必须是 1-2 个窗口编号的数组');
    }
    const windowCount = windowCountFor(id);
    windows = selection.windows.map((value) => {
      const index = Number(value);
      if (!Number.isInteger(index) || index < 0 || index >= windowCount) {
        throw new Error(`selector_invalid_window_range: 窗口 ${value} 越界（该卡共 ${windowCount} 窗）`);
      }
      return index;
    });
  }
  return { select: id, windows };
}

module.exports = {
  dateOptions,
  datesOfEvent,
  evidenceWindows,
  queryTerms,
  rankWindows,
  resolveSelection,
};

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/*
 * agy-account-usage.js —— 额度读数：把 agy 自带 /usage 的报告规范化，以及据此做的两个判断
 *
 * 原始报告来自换号小帮手的 usage 操作（agy -p /usage --output-format json，在隔离目录里跑），形状：
 *   { ok: true, account: "acct1", groups: [{ name, description?, buckets: [{ id, name, window: "5h"|"weekly", remaining_fraction: 0..1, reset_time: ISO }] }], ms }
 * 规范化之后：
 *   { at: 毫秒, account: 号 id, groups: [{ key: 'gemini'|'gemini-argon'|'third-party'|<认不出就用原名>, name,
 *       buckets: [{ id, window: '5h'|'weekly'|<原样>, remaining: 0..1 或 null, resetAt: 毫秒 或 null }] }] }
 * 「读不到」是一等状态：remaining 为 null 表示未知，绝不当成 0 或 1；resetAt 读不出来也是 null。
 *
 * 两个判断（纯函数）：
 *   judgeQuota(reading, group, threshold)：撞到额度报错后核实这个组是不是真的用尽了 → 'available' | 'exhausted' | 'unknown'
 *   lowestRemaining(reading, group)：提前换号用，这个组 5 小时和每周两个桶里剩得最少的那个
 * 没有状态，不碰网络。
 */

const { groupOfBucketId } = require('./agy-model-groups.js');

// 核实额度用尽时的线：有桶剩不到这个比例就算真的用尽
const EXHAUSTED_BELOW = 0.1;

function remainingOf(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : null;
}

function resetOf(value) {
  if (typeof value !== 'string' || !value) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
}

function normalizeBucket(raw) {
  const b = raw && typeof raw === 'object' ? raw : {};
  return {
    id: typeof b.id === 'string' ? b.id : null,
    window: typeof b.window === 'string' && b.window ? b.window : null,
    remaining: remainingOf(b.remaining_fraction),
    resetAt: resetOf(b.reset_time),
  };
}

/** 一个组的 key：看它的桶 id 前缀（先判 argon）；一个都认不出就用报告里的组名原样。 */
function groupKeyOf(name, buckets) {
  for (const bucket of buckets) {
    const key = groupOfBucketId(bucket.id);
    if (key) return key;
  }
  return String(name || 'unknown');
}

function normalizeGroups(rawGroups) {
  const out = [];
  for (const g of Array.isArray(rawGroups) ? rawGroups : []) {
    if (!g || typeof g !== 'object') continue;
    const buckets = (Array.isArray(g.buckets) ? g.buckets : []).map(normalizeBucket);
    const name = typeof g.name === 'string' ? g.name.slice(0, 80) : '';
    out.push({ key: groupKeyOf(name, buckets), name, buckets });
  }
  return out;
}

/** 小帮手的原始回复 → 规范化的读数。 */
function normalizeUsageReport(raw, at) {
  return {
    at,
    account: raw && typeof raw.account === 'string' ? raw.account : null,
    groups: normalizeGroups(raw && raw.groups),
  };
}

function groupOf(reading, group) {
  if (!reading || !Array.isArray(reading.groups)) return null;
  return reading.groups.find((g) => g.key === group) || null;
}

const percent = (r) => (r === null || r === undefined ? '未知' : `${Math.round(r * 100)}%`);

/**
 * 撞到额度报错后的核实：
 *   这个组报出来的桶都读到了、都 ≥ threshold → { verdict: 'available', remaining: { '5h': x, weekly: y } }（不是真的用尽）
 *   有桶读到了且 < threshold → { verdict: 'exhausted', until: 这些桶里最晚的 resetAt（都读不出来就 null）}
 *   别的（没读数、没这个组、有桶读不到而读到的都还够）→ { verdict: 'unknown' }
 * 只有每周桶的组（Argon）按「报出来的桶」算。
 */
function judgeQuota(reading, group, threshold = EXHAUSTED_BELOW) {
  const g = groupOf(reading, group);
  if (!g || !g.buckets.length) return { verdict: 'unknown' };
  const low = g.buckets.filter((b) => b.remaining !== null && b.remaining < threshold);
  if (low.length) {
    const resets = low.map((b) => b.resetAt).filter((x) => x !== null);
    return { verdict: 'exhausted', until: resets.length ? Math.max(...resets) : null, buckets: low };
  }
  if (g.buckets.some((b) => b.remaining === null)) return { verdict: 'unknown' };
  const remaining = {};
  for (const b of g.buckets) remaining[b.window || b.id] = b.remaining;
  return { verdict: 'available', remaining };
}

/** 这个组 5 小时和每周两个桶里（读到的）剩得最少的那个：{ remaining, resetAt, window }；一个都没读到返回 null。 */
function lowestRemaining(reading, group) {
  const g = groupOf(reading, group);
  if (!g) return null;
  let best = null;
  for (const b of g.buckets) {
    if (b.remaining === null || (b.window !== '5h' && b.window !== 'weekly')) continue;
    if (!best || b.remaining < best.remaining) best = { remaining: b.remaining, resetAt: b.resetAt, window: b.window };
  }
  return best;
}

module.exports = { EXHAUSTED_BELOW, normalizeUsageReport, normalizeGroups, judgeQuota, lowestRemaining, groupOf, percent };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/*
 * agy-quota-retry.js —— 从额度报错（AgyQuotaError）里读「什么时候恢复」（多号自动换号用）
 *
 * 输入：错误对象（message、raw.error、raw.stderr 三处文字）和当前时刻。输出：{ until（毫秒时间戳）, basis } 或 null。
 * 纯函数，没有状态。
 *
 * 真实的额度报错文案还没有实测过样本（agy-acp-client.js ERROR_RULES 的注释同样如此）。这里只认几种常见的、
 * 意思不会弄错的写法（Google RPC 的 RetryInfo、Gemini CLI 风格的「quota will reset after 2h30m」、
 * HTTP 的 Retry-After、「reset at <带时区的时间>」），读不出来就返回 null，由调用方用配置的缺省冷却，不猜。
 *   相对时长：retryDelay: "37s" · retry after 120 seconds · try again in 5 minutes · resets in 5 hours · reset after 2h30m5s
 *             · Retry-After: 120（只有这一种写法允许不带单位，按秒）
 * 绝对时刻可用带 Z 或数值时区偏移的 ISO 时间，也可用 10 位 Unix 秒。没有时区的时间文本不能确定绝对时刻。
 * 读出来的时长要大于 0、不超过 30 天，绝对时刻要在未来 30 天内；否则当作没读出来。
 */

const MAX_WAIT_MS = 30 * 24 * 3600 * 1000;
const UNIT = '(?:ms|milliseconds?|seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|[smhd])';
const TOKEN_RE = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${UNIT})(?![a-z])`, 'iy');
const UNIT_MS = Object.freeze({
  ms: 1, millisecond: 1, milliseconds: 1,
  s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000,
  m: 60000, min: 60000, mins: 60000, minute: 60000, minutes: 60000,
  h: 3600000, hr: 3600000, hrs: 3600000, hour: 3600000, hours: 3600000,
  d: 86400000, day: 86400000, days: 86400000,
});
// 触发词：后面紧跟时长。retry-after / retryDelay 后面允许是不带单位的秒数
const DELAY_TRIGGER = /(retry[-_ ]?after|retry[-_ ]?delay|retry(?:ing)?\s+(?:after|in)|try again\s+(?:after|in)|resets?\s+(?:after|in)|available again\s+(?:after|in))["'\\:=\s]{0,8}/gi;
const ABSOLUTE_TRIGGER = /reset(?:s|[-_ ]?time|[-_ ]?at)?(?:\s+at)?["'\\\s:=]{0,10}([0-9][0-9T:.\-+\sZz]{8,40})/gi;

/** 从 text 开头起连着读时长（「2h30m5s」「1 hour 5 minutes」「36.3s」）；一个都没有返回 null。 */
function readDuration(text, allowBareSeconds) {
  let total = 0;
  let pos = 0;
  let any = false;
  for (;;) {
    TOKEN_RE.lastIndex = pos;
    const m = TOKEN_RE.exec(text);
    if (!m) break;
    total += Number(m[1]) * UNIT_MS[m[2].toLowerCase()];
    any = true;
    pos = TOKEN_RE.lastIndex;
    const gap = /^(?:\s*(?:and|,)\s*|\s*)/i.exec(text.slice(pos));
    pos += gap ? gap[0].length : 0;
  }
  if (any) return Math.round(total);
  if (allowBareSeconds) {
    const bare = /^(\d+(?:\.\d+)?)(?![\d.]*\s*[a-z])/i.exec(text);
    if (bare) return Math.round(Number(bare[1]) * 1000);
  }
  return null;
}

function readAbsolute(raw) {
  const text = raw.trim().replace(/[.\s]+$/, '');
  if (/^\d{10}$/.test(text)) return Number(text) * 1000;
  if (/^\d{13}$/.test(text)) return Number(text);
  // 必须明写时区（Z 或 ±hh:mm / ±hhmm），否则不知道是哪里的几点，不猜
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) return null;
  const at = Date.parse(text.replace(/\s+/, 'T').replace(/\s+/g, ''));
  return Number.isFinite(at) ? at : null;
}

function errorTexts(error) {
  const out = [];
  if (!error) return out;
  out.push(String(error.message || ''));
  try { if (error.raw && error.raw.error) out.push(JSON.stringify(error.raw.error)); } catch (_) { /* ignore */ }
  if (error.raw && typeof error.raw.stderr === 'string') out.push(error.raw.stderr);
  return out.filter(Boolean);
}

/** 读恢复时刻。basis：'retry-after'（相对时长）| 'reset-at'（绝对时刻）。读不出来返回 null。 */
function parseQuotaRecovery(error, now) {
  for (const text of errorTexts(error)) {
    const found = scan(text, now);
    if (found) return found;
  }
  return null;
}

function scan(text, now) {
  for (const m of text.matchAll(DELAY_TRIGGER)) {
    const rest = text.slice(m.index + m[0].length, m.index + m[0].length + 60);
    const ms = readDuration(rest, /retry[-_ ]?after|retry[-_ ]?delay/i.test(m[1]));
    if (ms !== null && ms > 0 && ms <= MAX_WAIT_MS) return { until: now + ms, basis: 'retry-after' };
  }
  for (const m of text.matchAll(ABSOLUTE_TRIGGER)) {
    const at = readAbsolute(m[1]);
    if (at !== null && at > now && at - now <= MAX_WAIT_MS) return { until: at, basis: 'reset-at' };
  }
  return null;
}

module.exports = { parseQuotaRecovery, readDuration, MAX_WAIT_MS };

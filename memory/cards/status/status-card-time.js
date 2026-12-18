// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 从用户说的时刻短语里抠钟点（12 小时制，只用于回顾归并时对段）；抠不出返回 null
const CN_DIGITS = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function hourOfWhen(when) {
  const m = String(when || '').match(/(?:^|[^0-9])([0-9]{1,2}|[零一二两三四五六七八九]?十?[零一二两三四五六七八九]?)\s*[点:：时]/u);
  if (!m || !m[1]) return null;
  const t = m[1];
  if (/^\d+$/.test(t)) return Number(t) % 12;
  let n;
  if (t.includes('十')) {
    const [tens, ones] = t.split('十');
    n = (tens ? CN_DIGITS[tens] : 1) * 10 + (ones ? CN_DIGITS[ones] : 0);
  } else n = CN_DIGITS[t];
  return Number.isFinite(n) ? n % 12 : null;
}

// 中文/阿拉伯数字 0–59
function cnNumber(text) {
  const t = String(text || '');
  if (/^\d+$/.test(t)) return Number(t);
  if (!t) return null;
  if (t.includes('十')) {
    const [tens, ones] = t.split('十');
    const a = tens ? CN_DIGITS[tens] : 1;
    const b = ones ? CN_DIGITS[ones] : 0;
    return Number.isFinite(a) && Number.isFinite(b) ? a * 10 + b : null;
  }
  return Number.isFinite(CN_DIGITS[t]) ? CN_DIGITS[t] : null;
}

const CN_NUM = '[0-9]{1,2}|[零一二两三四五六七八九十]{1,3}';
// 将用户说的钟点换算成东八区时刻，供卡片展示睡眠起止和持续时间。
// 取「不晚于说这句话的时刻」的最近一次；时段词（凌晨/早上/中午/下午/晚上/半夜）定上下午，
// 没有时段词就在 12 小时两个候选里取不晚于说话时刻的那个。「左右」「多」「大概」标 approx。
// 算不出（「刚才」「睡前」「傍晚」）返回 null——不硬猜。
// 模型偶尔把消息时间戳（ISO）当成「用户说的时刻」填进 when——那等于 said_now，不是用户说的钟点
function isSaidNow(when) {
  const text = String(when || '').trim();
  return !text || text === 'said_now' || /^\d{4}-\d{2}-\d{2}T/.test(text);
}

function resolveWhenAt(when, msgAtIso, { anchorIso = null } = {}) {
  if (isSaidNow(when)) return null;
  const text = String(when || '');
  const msgMs = Date.parse(msgAtIso);
  if (!text || !Number.isFinite(msgMs)) return null;
  const m = text.match(new RegExp(`(${CN_NUM})\\s*(?:[点时:：])\\s*(半|${CN_NUM})?\\s*(?:分)?`, 'u'));
  if (!m) return null;
  let hour = cnNumber(m[1]);
  let minute = m[2] === '半' ? 30 : (m[2] ? cnNumber(m[2]) : 0);
  if (!Number.isFinite(hour) || hour > 24 || !Number.isFinite(minute) || minute > 59) return null;
  const approx = /左右|多|大概|差不多|估计|快/.test(text);
  if (/多/.test(text) && !m[2]) minute = 10;
  const period = (text.match(/凌晨|半夜|夜里|早上|早晨|清晨|上午|中午|下午|傍晚|晚上/) || [])[0];
  let candidates;
  // 晚上/半夜/夜里 配 12 点是 0 点、配 1–5 点是凌晨（原来晚上十二点、晚上一点算成白天）；
  // 不带时段的 12 点 0 点和正午两个候选都给，照下面的规则取不晚于说话时刻的最近一个
  const night = period === '晚上' || period === '半夜' || period === '夜里';
  if (period === '凌晨' || (night && (hour <= 5 || hour === 12))) candidates = [hour % 12];
  else if (period === '早上' || period === '早晨' || period === '清晨' || period === '上午') candidates = [hour % 12];
  else if (period === '中午') candidates = [hour < 6 ? hour + 12 : hour];
  else if (period) candidates = [hour < 12 ? hour + 12 : hour];
  else candidates = hour === 12 ? [0, 12] : hour >= 12 ? [hour % 24] : [hour, hour + 12];
  const dayMs = 24 * 3600000;
  const bjMidnightUtc = Math.floor((msgMs + 8 * 3600000) / dayMs) * dayMs - 8 * 3600000;
  // 回顾归并用 anchorIso 锁住所归入的历史段，以消解半天制钟点。
  const anchorMs = Date.parse(anchorIso);
  let best = null;
  for (const h of candidates) {
    for (const back of [0, 1]) {
      const ms = bjMidnightUtc - back * dayMs + (h * 60 + minute) * 60000;
      // 允许五分钟的口误窗口。
      if (ms > msgMs + 5 * 60000 || msgMs - ms > dayMs) continue;
      if (best == null) { best = ms; continue; }
      const better = Number.isFinite(anchorMs)
        ? Math.abs(ms - anchorMs) < Math.abs(best - anchorMs)
        : ms > best;
      if (better) best = ms;
    }
  }
  return best == null ? null : { iso: new Date(best).toISOString(), approx };
}

module.exports = { hourOfWhen, isSaidNow, resolveWhenAt };

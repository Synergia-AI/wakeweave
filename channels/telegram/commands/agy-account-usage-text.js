// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
/* /model 的账号和额度正文来自引擎 describeModels().agyMain，渲染是纯函数。
 * 显示当前账号、额度模型组、读取时效、各窗口剩余额度与重置时刻。
 * 账号行可标记冷却、重新登录、临时走 API 以及最近换号的原因。时刻沿用号池的东八区格式。
 * 读取失败显示未知，禁用时单独说明。只显示账号 id 或主号标签，避免显示邮箱。
 */

const { formatShanghai, formatShanghaiClock } = require('../../../core/time/shanghai-clock-format.js');
const { accountFailure } = require('../../../providers/agy/accounts/agy-account-client.js');
const { accountName } = require('../../../providers/agy/accounts/agy-account-pool.js');
const { modelGroupOf, groupLabel } = require('../../../providers/agy/accounts/agy-model-groups.js');
const { percent } = require('../../../providers/agy/accounts/agy-account-usage.js');

const SWITCH_REASON_TEXT = Object.freeze({
  quota: '额度用尽', early: '提前换号', auth: '登录失效', manual: '手动', 'model-missing': '没有当前模型',
});

// 小帮手和读数的失败原因 → 面板上的短中文
const USAGE_ERROR_TEXT = Object.freeze({
  disabled: '额度读数没开',
  timeout: '查询超时',
  busy: '正在换号，稍后再点',
  'main-account': '现役是大号，不查额度',
  'no-active-marker': '小帮手不知道现役是哪个号',
  'no-credentials': '现役位置没有登录凭据',
  'not-json': 'agy 回的不是 JSON',
  'not-usage': 'agy 回的不是额度报告',
  'bad-request': '小帮手不认这个请求（多半是还没装新版）',
  'account-mismatch': '读到的不是现役号',
  'no-account': '读数里没有号',
  'closed-without-reply': '小帮手没回话就断了',
});

function usageErrorText(reason) {
  const r = String(reason || '').trim();
  if (!r) return '原因不明';
  if (USAGE_ERROR_TEXT[r]) return USAGE_ERROR_TEXT[r];
  if (r.startsWith('timeout:')) return '等小帮手回话超时';
  if (r.startsWith('socket-error:') || r.startsWith('connect-failed:')) return '连不上小帮手';
  if (/^exit:-?\d{1,3}$/u.test(r)) return `agy 退出码 ${r.slice(5, 12)}`;
  return '原因不明';
}

function blockOf(agy) {
  const block = agy && agy.accounts;
  return block && typeof block === 'object' && (Array.isArray(block.pool) || Array.isArray(block.accounts)) ? block : null;
}

function ago(at, now) {
  const minutes = Math.max(0, Math.floor((now - at) / 60000));
  if (minutes < 1) return '刚刚读';
  if (minutes < 60) return `${minutes} 分钟前读`;
  return `${Math.floor(minutes / 60)} 小时前读`;
}

function bucketLine(bucket) {
  const label = bucket.window === '5h' ? '5 小时' : bucket.window === 'weekly' ? '每周' : String(bucket.window || bucket.id || '?');
  const left = bucket.remaining === null || bucket.remaining === undefined ? '剩 未知' : `剩 ${percent(bucket.remaining)}`;
  const when = bucket.resetAt ? (bucket.window === '5h' ? formatShanghaiClock(bucket.resetAt) : formatShanghai(bucket.resetAt)) : '';
  return `${label} ${left}${when ? ` · ${when} 重置` : ''}`;
}

/** 额度那几行（当前模型所在组）。 */
function usageLines(block, group, now) {
  const u = block.usage;
  if (!u || !u.enabled) return ['额度读数没开'];
  const head = `额度 · ${groupLabel(group)} 组`;
  const failed = u.error ? `上次没读成：${usageErrorText(u.error)}` : '';
  if (!u.at) return [`${head}：未知${failed ? `（${failed}）` : '（还没读过）'}`];
  const g = (u.groups || []).find((x) => x.key === group);
  const lines = [`${head}（${ago(u.at, now)}${failed ? `；${failed}` : ''}）`];
  if (!g || !g.buckets || !g.buckets.length) lines.push('这个组没读到：未知');
  else for (const b of g.buckets) lines.push(bucketLine(b));
  return lines;
}

/** 其它号上一次的读数（当前组，一行一个；没读过的不写）。 */
function otherReadings(block, group) {
  const out = [];
  for (const p of block.pool || []) {
    if (p.id === block.active || !p.usage || !p.usage.at) continue;
    const g = (p.usage.groups || []).find((x) => x.key === group);
    if (!g) continue;
    const parts = g.buckets.map((b) => `${b.window === '5h' ? '5 小时' : b.window === 'weekly' ? '每周' : b.window} ${percent(b.remaining)}`);
    out.push(`${p.label || p.id} 上次读数 ${formatShanghai(p.usage.at)}：${parts.join(' · ') || '未知'}`);
  }
  return out;
}

/** 冷却中、需要重新登录的号，各一行。 */
function poolStateLines(block) {
  const out = [];
  for (const p of block.pool || []) {
    const name = p.label || p.id;
    const entries = Object.entries(p.cooldowns || {});
    if (p.state === 'needs-login') {
      const latest = entries.length ? Math.max(...entries.map(([, until]) => until)) : null;
      out.push(`${name} 需要重新登录${latest ? `（冷却到 ${formatShanghai(latest)}）` : ''}`);
    } else if (entries.length) {
      out.push(`${name} 冷却：${entries.map(([g, until]) => `${groupLabel(g)} 到 ${formatShanghai(until)}`).join('、')}`);
    }
  }
  return out;
}

function switchLine(sw) {
  if (!sw || !sw.to) return null;
  const atMs = typeof sw.at === 'string' ? Date.parse(sw.at) : Number(sw.at);
  const at = formatShanghai(atMs);
  const why = SWITCH_REASON_TEXT[sw.reason] || '原因不明';
  const result = sw.ok === false ? `，没换成：${accountFailure(sw.detail)}` : '';
  return `最近换号${at ? ` ${at}` : ''}：${accountName(sw.from) || '?'} → ${accountName(sw.to)}（${why}${result}）`;
}

/** 现在实际走哪条线：私聊是 API、拥挤暂缓、额度冷却 → API；否则 CLI。 */
function routeText(agy, block, now) {
  const owner = (agy && (agy.backend || agy.owner)) === 'agy' ? 'agy' : 'api';
  if (owner !== 'agy') return '现在走 API';
  const cooling = agy.quotaCooldownUntil && Date.parse(agy.quotaCooldownUntil) > now;
  if ((block.busyUntil && block.busyUntil > now) || cooling) return '现在暂走 API';
  return '现在走 CLI';
}

/** 面板正文里关于号和额度的全部几行；没开号池返回空数组。 */
function formatAccountUsageLines(agy, now = Date.now()) {
  const block = blockOf(agy);
  if (!block) return [];
  const group = modelGroupOf(agy && agy.modelId);
  const current = accountName(block.active) || '未知（不在池里）';
  const lines = [`号：当前 ${current}（${routeText(agy, block, now)}）`];
  lines.push(...usageLines(block, group, now));
  lines.push(...otherReadings(block, group));
  lines.push(...poolStateLines(block));
  if (block.busyUntil && block.busyUntil > now) lines.push(`拥挤，暂走 API 到 ${formatShanghaiClock(block.busyUntil)}`);
  const sw = switchLine(block.lastSwitch);
  if (sw) lines.push(sw);
  return lines;
}

module.exports = { formatAccountUsageLines, usageErrorText, bucketLine, switchLine, SWITCH_REASON_TEXT };

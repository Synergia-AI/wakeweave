// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');
const { groupPackagingMode } = require('../../../core/turn/group-packaging.js');

const { isSaidNow, resolveWhenAt } = require('./status-card-time');
const { visibleSleepEvents, SLEEP_TYPE_ORDER, visibleSymptoms,
  visibleMeals } = require('./status-card-windows');
const { SLEEP_SILENCE_MIN_MS, ROLLING_WINDOW_MS, ACTIVITY_STALE_MS } = require('./status-card-limits');
const { MEAL_PLACEHOLDER } = require('./status-card-evidence');

// ── 渲染 ────────────────────────────────────────────────────────────────────
function fmtBeijing(iso) {
  if (!iso) return '未知';
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(new Date(iso)).replace(/\//g, '-');
  } catch (_) { return String(iso); }
}

function hoursBetween(fromIso, nowMs) {
  const from = new Date(fromIso).getTime();
  if (!Number.isFinite(from)) return null;
  return Math.max(0, (nowMs - from) / 3600000);
}

function refTag(...items) {
  const refs = [...new Set(items.flat().filter((item) => item && item.ref).map((item) => `#${item.ref}`))];
  return refs.length ? `〔${refs.join(' ')}〕` : '';
}

// 用户说的钟点算出来了就用算出来的；没说钟点就用说话时刻；说了却算不出（「傍晚」）就如实说不清
function sleepTime(e) {
  if (e.whenAt) return { iso: e.whenAt, approx: Boolean(e.approx) };
  // 改版前落卡的事件只有 when 文字没有 whenAt：渲染时现算，不改存量事实
  if (e.when && !isSaidNow(e.when)) return resolveWhenAt(e.when, e.saidAt || e.at);
  return { iso: e.at, approx: false };
}

function fmtTime(t) {
  return t ? `${t.approx ? '约 ' : ''}${fmtBeijing(t.iso)}` : '时刻没说清';
}

function fmtDuration(ms) {
  const minutes = Math.floor(ms / 60000); // 展示时长按整分钟向下取整，与估算口径一致。
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

// 改版：一段睡眠写成「几点 → 几点，睡了多久」，不贴原话，每段带〔#编号〕可回查。
// 推算出来的（睡后首次发言、按最后发言估算）明写推算，不冒充人类亲口说的。
function describeSleepChain(card, nowMs) {
  const names = requirePersonaSection('names');
  // 相隔不足八分钟（按整分钟计为七分钟）的重复亲口醒来只在展示中归并，原事实和日志保持不变。
  const all0 = visibleSleepEvents(card, nowMs);
  // 改版前同一句话拆出的重复（一条带钟点、一条 said_now）只在展示中归并，存量事实不动
  const sameMsgRicher = (e) => isSaidNow(e.when) && all0.some((o) => o !== e && o.type === e.type
    && !isSaidNow(o.when) && String(o.saidAt || o.at) === String(e.saidAt || e.at));
  const effective = (e) => sleepTime(e)?.iso || e.at;
  const events = all0.filter((e) => !sameMsgRicher(e))
    .sort((a, b) => String(effective(a)).localeCompare(String(effective(b)))
      || (SLEEP_TYPE_ORDER[a.type] ?? 2) - (SLEEP_TYPE_ORDER[b.type] ?? 2))
    .filter((event, index, all) => {
    if (event.type !== 'woke_up' || event.when) return true;
    let first = index;
    while (first > 0 && all[first - 1].type === 'woke_up' && !all[first - 1].when) first -= 1;
    return index === first || Date.parse(event.at) - Date.parse(all[first].at) >= 8 * 60 * 1000;
  });
  if (!events.length) return `（24 小时内${names.ownerPronoun}没有说过入睡/醒来，不推断）`;
  const parts = [];
  for (let i = 0; i < events.length; i += 1) {
    const e = events[i];
    const next = events[i + 1];
    if (e.type === 'fell_asleep' && next && (next.type === 'woke_up' || next.type === 'active_after_sleep')) {
      const start = sleepTime(e);
      const end = sleepTime(next);
      const derived = next.type === 'active_after_sleep';
      let text = `${fmtTime(start)} 入睡 → ${fmtTime(end)} ${derived ? '再次发言（推算已醒）' : '醒来'}`;
      const intervening = derived && start && end && (card.ownerActivityTimes || []).find(at =>
        Date.parse(at) > Date.parse(start.iso) && Date.parse(at) < Date.parse(end.iso));
      if (start && end && Date.parse(end.iso) > Date.parse(start.iso)) {
        const approx = start.approx || end.approx || derived;
        text += `，${approx ? '约 ' : ''}${fmtDuration(Date.parse(end.iso) - Date.parse(start.iso))}${derived ? '（推算）' : ''}`;
      }
      if (intervening) text += `；中间 ${fmtBeijing(intervening)} 也有发言，上述为两端间隔，不推断连续睡眠`;
      parts.push(text + refTag(e, next));
      i += 1;
    } else if (e.type === 'fell_asleep') {
      const start = sleepTime(e)?.iso || e.at;
      const spoke = (card.ownerActivityTimes || []).find(at => Date.parse(at) > Date.parse(start)
        && (!next || Date.parse(at) < Date.parse(effective(next))));
      parts.push(`${fmtTime(sleepTime(e))} 入睡，${spoke ? fmtBeijing(spoke) + ' 有发言；确切醒时未知，不推断连续睡眠' : '之后还没有醒来的记录'}${refTag(e)}`);
    } else if (e.type === 'woke_up') {
      let text = `${fmtTime(sleepTime(e))} 醒来`;
      const previous = (card.ownerActivityTimes || []).filter((at) => Date.parse(at) < Date.parse(e.at)).sort().at(-1);
      const gap = Date.parse(e.at) - Date.parse(previous);
      if (!e.when && Number.isFinite(gap) && gap > SLEEP_SILENCE_MIN_MS && gap <= ROLLING_WINDOW_MS) {
        text += `，约 ${fmtDuration(gap)}（按最后发言到醒来推算，入睡时刻${names.ownerPronoun}没说）`;
      } else text += '，入睡时刻未知';
      parts.push(text + refTag(e));
    } else {
      parts.push(`${fmtBeijing(e.at)} 再次发言（推算已醒），入睡时刻未知${refTag(e)}`);
    }
  }
  return parts.join('；');
}

function describeSymptoms(card, nowMs) {
  const names = requirePersonaSection('names');
  const items = visibleSymptoms(card, nowMs);
  if (!items.length) return `（24 小时内${names.ownerPronoun}没说过不舒服）`;
  return items.map((s) => {
    const base = `${s.symptom}（${fmtBeijing(s.saidAt)} 说起）`;
    if (s.resolved) {
      const why = s.resolved.because ? `，原因：${s.resolved.because}` : '';
      return `${base} → 已好转（${fmtBeijing(s.resolved.at)}${why}）${refTag(s)}`;
    }
    return base + refTag(s);
  }).join('；');
}

const RELATIVE_NOW_WHEN = /^(?:刚才|刚刚|刚|方才|才|现在|这会儿?|此刻|正在)$/u;
function describeMeals(card, nowMs) {
  const names = requirePersonaSection('names');
  const all = visibleMeals(card, nowMs);
  const meals = all.filter((m) => !MEAL_PLACEHOLDER.test(m.food)
    || !all.some((o) => o !== m && String(o.saidAt) === String(m.saidAt) && !MEAL_PLACEHOLDER.test(o.food)));
  if (!meals.length) return `（24 小时内${names.ownerPronoun}没说过吃了什么）`;
  return meals.map((meal) => {
    // 相对时刻必须随消息时间展示，避免读者把数小时前的描述误解为当前事件。
    // 「刚才」这类贴着说话时刻的词，一小时后就只写说话的钟点，不再写「刚才」。
    const justNow = RELATIVE_NOW_WHEN.test(String(meal.when || '').trim());
    const stale = justNow && !(hoursBetween(meal.saidAt, nowMs) < 1);
    const time = meal.whenAt
      ? `${meal.approx ? '约 ' : ''}${fmtBeijing(meal.whenAt)}`
      : meal.when && !stale ? `${meal.when}（${fmtBeijing(meal.saidAt)} 提到）` : fmtBeijing(meal.saidAt);
    return `${time} ${MEAL_PLACEHOLDER.test(meal.food) ? '吃了（没说吃的什么）' : meal.food}${refTag(meal)}`;
  }).join('；');
}

// 洞1：活动栏与身体栏同权过期——超时不许当「现在」，标「当前未知」。
function describeActivity(card, nowMs) {
  const names = requirePersonaSection('names');
  if (!card.activity) return `（未知——${names.ownerPronoun}没说，不猜）`;
  const h = hoursBetween(card.activity.saidAt, nowMs);
  if (h != null && h * 3600000 > ACTIVITY_STALE_MS) {
    return `${Math.floor(h)} 小时前在${card.activity.doing.replace(/^在/, '')}，现在未知${refTag(card.activity)}`;
  }
  return `${card.activity.doing}（${fmtBeijing(card.activity.saidAt)} 说）${refTag(card.activity)}`;
}

// 网页与 Hub 的结论快照和模型注入共用措辞，
function buildCardView(card, nowMs) {
  return {
    computedAt: new Date(nowMs).toISOString(),
    timezone: 'Asia/Shanghai',
    sleep: describeSleepChain(card, nowMs),
    meals: describeMeals(card, nowMs),
    body: describeSymptoms(card, nowMs),
    activity: describeActivity(card, nowMs),
  };
}

const STATUS_LOOKUP_LINE = '要核对原话：search_memory，path=status-card/，literal=true，pattern=编号（不带 #）。';

// 新版卡里只放事实，几行固定规则挪到开窗时说一次（statusRulesBlock）。
// 静默按半小时取整：原来精确到 0.1 小时，每一轮都是一份新卡，agy 那扇连续窗里就每轮整块重贴一次。
function silenceText(hours) {
  if (hours < 0.5) return '静默不到半小时';
  const half = Math.floor(hours * 2) / 2;
  return `静默约 ${Number.isInteger(half) ? half : half.toFixed(1)} 小时`;
}

// withLookup=false：用在调不了工具的那条线上（agy 不带工具的开窗），不放「用 search_memory 核对原话」那句。
function statusRulesBlock({ packaging, withLookup = true } = {}) {
  if (groupPackagingMode({ mode: packaging }) === 'legacy') return '';
  const names = requirePersonaSection('names');
  const status = requirePersonaSection('status');
  return [
    '',
    '',
    `【${names.owner} 现实状态卡怎么用】`,
    status.STATUS_CONTEXT_RULE,
    status.STATUS_SCENE_RULES,
    '卡上的「静默」仅为未观测到消息，不代表任何状态。',
    ...(withLookup ? [STATUS_LOOKUP_LINE] : []),
  ].join('\n');
}

// 模型只见结论。后台保留原话，可按编号追溯。
function renderStatusInjection(card, { now = Date.now(), packaging } = {}) {
  const names = requirePersonaSection('names');
  const status = requirePersonaSection('status');
  const silentHours = card.lastActiveAt ? hoursBetween(card.lastActiveAt, now) : null;
  if (groupPackagingMode({ mode: packaging }) !== 'legacy') {
    return [
      `【${names.owner} 现实状态卡（结论，时刻均为东八区；〔#编号〕可回查${names.ownerPronoun}的原话；怎么用见开窗时那段说明）】`,
      `睡眠（24h 内）：${describeSleepChain(card, now)}`,
      `吃（24h 内）：${describeMeals(card, now)}`,
      `身体：${describeSymptoms(card, now)}`,
      `活动：${describeActivity(card, now)}`,
      `静默：${card.lastActiveAt ? `最后活跃 ${fmtBeijing(card.lastActiveAt)}（${silenceText(silentHours)}）` : '（尚无记录）'}`,
    ].join('\n');
  }
  return [
    `【${names.owner} 现实状态卡（结论，时刻均为东八区；〔#编号〕可回查${names.ownerPronoun}的原话）】`,
    status.STATUS_CONTEXT_RULE,
    status.STATUS_SCENE_RULES,
    STATUS_LOOKUP_LINE,
    `睡眠（24h 内）：${describeSleepChain(card, now)}`,
    `吃（24h 内）：${describeMeals(card, now)}`,
    `身体：${describeSymptoms(card, now)}`,
    `活动：${describeActivity(card, now)}`,
    `静默：${card.lastActiveAt
      ? `最后活跃 ${fmtBeijing(card.lastActiveAt)}（静默 ${silentHours.toFixed(1)} 小时，仅为未观测到消息，不代表任何状态）`
      : '（尚无记录）'}`,
  ].join('\n');
}

// /state 与前端的后台版：结论 + 每个编号对应的原话，给人类抽查账本用
function renderStateCommand(card, { now = Date.now() } = {}) {
  const quoteLine = (item, extra = '') => `   · ${item.ref ? `#${item.ref} ` : ''}${fmtBeijing(item.saidAt || item.at)}「${item.quote}」${extra}`;
  const lines = [
    requirePersonaSection('ui').STATUS_LEDGER_TITLE,
    '',
    `— 睡眠（24h 滚动）—\n${describeSleepChain(card, now)}`,
  ];
  for (const e of visibleSleepEvents(card, now)) lines.push(quoteLine(e));
  lines.push('', `— 吃（24h 滚动）—\n${describeMeals(card, now)}`);
  for (const meal of visibleMeals(card, now)) lines.push(quoteLine(meal));
  lines.push('', `— 身体（24h 滚动）—\n${describeSymptoms(card, now)}`);
  for (const s of visibleSymptoms(card, now)) {
    lines.push(quoteLine(s, `${s.resolved ? ` → 「${s.resolved.quote}」` : ''} [${s.id}]`));
  }
  lines.push('', `— 活动 —\n${describeActivity(card, now)}`);
  if (card.activity) lines.push(quoteLine(card.activity));
  const silent = card.lastActiveAt ? hoursBetween(card.lastActiveAt, now) : null;
  lines.push('', '— 静默 —');
  lines.push(card.lastActiveAt
    ? `最后活跃 ${fmtBeijing(card.lastActiveAt)}（静默 ${silent.toFixed(1)} 小时）`
    : '（尚无记录）');
  lines.push('', `卡片更新于 ${fmtBeijing(card.updatedAt)}`);
  return lines.join('\n');
}

module.exports = { buildCardView, renderStatusInjection, renderStateCommand, statusRulesBlock };

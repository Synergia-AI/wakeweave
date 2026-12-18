// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DEGRADED_RETRY_MS, PERIOD_REWRITE_DAY_SETTLE_MS, PERIOD_REWRITE_MIN_GAP_MS } = require('./memory-card-contracts.js');

const managerPorts = new WeakMap();

function dependencies(manager) {
  if (managerPorts.has(manager)) return managerPorts.get(manager);
  const ports = {
    get store() { return manager.store; },
    _backfillManifest: (...args) => manager._backfillManifest(...args),
    get _pendingDayBackfillCache() { return manager._pendingDayBackfillCache; },
    set _pendingDayBackfillCache(value) { manager._pendingDayBackfillCache = value; },
    _backfillTargets: (...args) => manager._backfillTargets(...args),
    get _inMaintainPass() { return manager._inMaintainPass; },
    get solCardWriter() { return manager.solCardWriter; },
    set solCardWriter(value) { manager.solCardWriter = value; },
    get _degradedAttempts() { return manager._degradedAttempts; },
    get _nextWakeAt() { return manager._nextWakeAt; },
    set _nextWakeAt(value) { manager._nextWakeAt = value; },
    _pendingDayBackfill: (...args) => manager._pendingDayBackfill(...args),
    _periodWriter: (...args) => manager._periodWriter(...args),
    get _backfillIdleUntil() { return manager._backfillIdleUntil; },
    set _backfillIdleUntil(value) { manager._backfillIdleUntil = value; },
    _backfillDone: (...args) => manager._backfillDone(...args),
    invalidateCards: (...args) => manager.invalidateCards(...args),
    _settleDay: (...args) => manager._settleDay(...args),
    _settleWeek: (...args) => manager._settleWeek(...args),
    _settleMonth: (...args) => manager._settleMonth(...args),
    invokeLog: (...args) => manager.log(...args),
  };
  managerPorts.set(manager, ports);
  return ports;
}

// 用新版生成流程补写旧卡。卡片目录中的补写清单按日、周、月列出目标编号。
// 仅在常规任务完成后补写，一次一张。最新卡已有专用写手版本时跳过，保留清单也不会反复消耗额度。
// 日卡补写使用指定的详细版写手，不走另一条中转渠道。
// 旧周期不带现在的「还欠着」。
function backfillManifest(ports) {
  try {
    return JSON.parse(fs.readFileSync(path.join(ports.store.directory, '补写清单.json'), 'utf8'));
  } catch (_) { return {}; }
}

function backfillTargets(ports) {
  const raw = ports._backfillManifest();
  return (Array.isArray(raw?.targets) ? raw.targets : []).map((target) => {
    const match = String(target).match(/^(day|week):(\d{4}-\d{2}-\d{2})$|^(month):(\d{4}-\d{2})$/);
    return match ? { target: String(target), cardType: match[1] || match[3], periodKey: match[2] || match[4] } : null;
  }).filter(Boolean);
}

function backfillDone(ports, cardType, periodKey) {
  const latest = ports.store.latestCard(cardType, periodKey);
  return (latest?.generationRoutes || []).some((route) => /-card-writer$/.test(String(route?.station || '')));
}

// 为每个目标日去读索引并核对 Markdown，会在同一轮周月检查里重复大量 I/O。
// 一次读取各日最新卡，同一维护轮内复用，下一轮再重新读取。
function pendingDayBackfill(ports) {
  if (ports._pendingDayBackfillCache) return ports._pendingDayBackfillCache;
  const targets = ports._backfillTargets().filter((item) => item.cardType === 'day');
  const latestDay = targets.length
    ? new Map(ports.store.latestCards('day').map((card) => [card.period?.key, card]))
    : new Map();
  const pending = new Set(targets
    .filter((item) => !(latestDay.get(item.periodKey)?.generationRoutes || [])
      .some((route) => /-card-writer$/.test(String(route?.station || ''))))
    .map((item) => item.periodKey));
  if (ports._inMaintainPass) ports._pendingDayBackfillCache = pending;
  return pending;
}

// 写手挂了退回的单版日卡，写手回来后半小时一试，直到换成两版。
function degradedRewriteDue(ports, card, nowMs) {
  if (!card?.degraded || !ports.solCardWriter) return false;
  const at = Date.parse(card.degraded.at || card.createdAt) || 0;
  const lastAttempt = ports._degradedAttempts?.get(card.period?.key) || 0;
  const retryAt = Math.max(at, lastAttempt) + DEGRADED_RETRY_MS;
  // Early checks must retain the same wake-up, not consume it or postpone it.
  if (nowMs < retryAt) ports._nextWakeAt = Math.min(ports._nextWakeAt ?? Infinity, retryAt);
  return nowMs >= retryAt;
}

// 周卡、月卡的第一版照常在日卡齐了就写；之后日卡一改就重写的那种，
// 等最新日卡定稿满六小时且上一版周期卡满十二小时，避免日卡连续定稿时反复重写周期卡。
// 只拦还在进行中、或刚结束 48 小时内的那一周/月（这段时间日卡还在一张张定稿）；更早的周月照常立刻重写，
// 补写把旧日卡换成两版后，周月卡要马上跟上。时钟对不上（日卡时间在「现在」之后）时不拦。
function periodRewriteDue(ports, previous, dayCards, nowMs, period = null) {
  const periodEnd = Date.parse(period?.endAt) || 0;
  if (periodEnd && periodEnd < nowMs - 48 * 60 * 60 * 1000) return true;
  const newestDayAt = Math.max(0, ...dayCards.map((card) => Date.parse(card?.createdAt) || 0));
  const previousAt = Date.parse(previous?.createdAt) || 0;
  if (newestDayAt > nowMs || previousAt > nowMs) return true;
  return nowMs - newestDayAt >= PERIOD_REWRITE_DAY_SETTLE_MS && nowMs - previousAt >= PERIOD_REWRITE_MIN_GAP_MS;
}

// 周卡、月卡「等这一周/月的日卡补完再写」只在补写真的在跑时才等。
// 清单暂停后如果仍等待，它覆盖的旧周期卡可能永远不生成。
// 日卡路径仍用 _pendingDayBackfill 避开旧日期，不受这里影响。
function awaitedDayBackfill(ports) {
  if (ports._backfillManifest()?.paused === true) return new Set();
  return ports._pendingDayBackfill();
}

async function settleBackfill(ports, sources, nowMs) {
  // paused 只停清单里的历史补写。targets 仍保留，让正常日卡路径继续避开这些旧日期；
  // 折叠、快照、今天以后自然结算的新卡都照常运行。
  if (ports._backfillManifest()?.paused === true) return null;
  if (!ports._periodWriter()) return null;
  ports._backfillIdleUntil = ports._backfillIdleUntil || new Map();
  for (const { target, cardType, periodKey } of ports._backfillTargets()) {
    if (ports._backfillDone(cardType, periodKey)) continue;
    // 补过一次（成败都算）或补不了（日卡没齐）的，六小时内不再看：失败时不连环烧，
    // 也免得每步都把整月日卡重读一遍
    if ((ports._backfillIdleUntil.get(target) || 0) > nowMs) continue;
    ports._backfillIdleUntil.set(target, nowMs + 6 * 60 * 60 * 1000);
    const latest = ports.store.latestCard(cardType, periodKey);
    // 同一批来源的旧卡不先记一笔作废，写出来也会被当成重复丢掉（和手动重建同一套规矩）；
    // 作废记录带 keepUntilReplaced，新卡没写成之前旧卡照常可用。
    if (latest && ports.store.latestCoverage(cardType, periodKey)?.status !== 'invalidated') {
      ports.invalidateCards([target], 'backfill-20261010');
    }
    let result;
    if (cardType === 'day') {
      const dayWriter = ports.solCardWriter;
      ports.solCardWriter = ports._periodWriter();
      try {
        result = await ports._settleDay(sources, nowMs, 0, periodKey);
      } finally {
        ports.solCardWriter = dayWriter;
      }
    } else {
      result = cardType === 'week'
        ? await ports._settleWeek(sources, nowMs, periodKey)
        : await ports._settleMonth(sources, nowMs, periodKey);
    }
    if (result && result.status !== 'idle') {
      const label = { day: '日', week: '周', month: '月' }[cardType];
      ports.invokeLog(`[memory] 补写旧${label}卡 ${periodKey}：${result.status}`);
      return { ...result, backfill: true };
    }
  }
  return null;
}

module.exports = { dependencies, backfillManifest, backfillTargets, backfillDone, pendingDayBackfill, degradedRewriteDue, periodRewriteDue, awaitedDayBackfill, settleBackfill };

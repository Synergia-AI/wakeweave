// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const { aggregateProvenance } = require("../../context/memory-context-compiler.js");
const { monthDayKeys } = require("./memory-card-files.js");
const {
  addDays,
  monthPeriod,
  operationalDayKey,
  weekKeyForDay,
  weekPeriod,
} = require("../../../core/history/memory-time.js");
const { MONTH_FROM_DAY_CARDS_SINCE, PERIOD_INDEX_CONTRACT, unique } = require('./memory-card-contracts.js');

const managerPorts = new WeakMap();

function dependencies(manager) {
  if (managerPorts.has(manager)) return managerPorts.get(manager);
  const ports = {
    get currentFollowups() { return manager.currentFollowups; },
    invokeCurrentFollowups: (...args) => manager.currentFollowups(...args),
    invokeLog: (...args) => manager.log(...args),
    get periodCardWriter() { return manager.periodCardWriter; },
    get solCardWriter() { return manager.solCardWriter; },
    get memoryPolicy() { return manager.memoryPolicy; },
    get recentWeekCount() { return manager.recentWeekCount; },
    get store() { return manager.store; },
    _awaitedDayBackfill: (...args) => manager._awaitedDayBackfill(...args),
    get policy() { return manager.policy; },
    _recordPending: (...args) => manager._recordPending(...args),
    _retryBlocked: (...args) => manager._retryBlocked(...args),
    _periodRewriteDue: (...args) => manager._periodRewriteDue(...args),
    get eventCards() { return manager.eventCards; },
    _generate: (...args) => manager._generate(...args),
    _detailedDayText: (...args) => manager._detailedDayText(...args),
    _followupInput: (...args) => manager._followupInput(...args),
    _periodWriter: (...args) => manager._periodWriter(...args),
    _briefDayText: (...args) => manager._briefDayText(...args),
  };
  managerPorts.set(manager, ports);
  return ports;
}

function followupInput(ports) {
  if (!ports.currentFollowups) return [];
  try {
    return [{ id: 'followups-current', text: `【事项账当前状态——「还欠着」只照抄这里，日卡里的未收尾、未了的线头不算】\n${ports.invokeCurrentFollowups()}` }];
  } catch (error) {
    ports.invokeLog(`[memory] 读事项账失败，这张卡不带：${diagnosticError(error)}`);
    return [];
  }
}

function periodWriter(ports) {
  const writer = ports.periodCardWriter || ports.solCardWriter;
  // 补写时这个包装会被塞进 solCardWriter，简要版原本要的 effort:none 被盖成 high。
  // 调用方给了 effort 就照它的，没给才默认 high。
  return writer ? (messages, meta, options = {}) => writer(messages, meta, { effort: 'high', ...options }) : null;
}

async function settleWeek(ports, sources, nowMs, only = null) {
  const currentWeek = weekKeyForDay(operationalDayKey(nowMs, ports.memoryPolicy.time));
  const weekKeys = only
    ? [only]
    : Array.from({ length: ports.recentWeekCount }, (_, index) => addDays(currentWeek, -7 * (index + 1)));
  // 一次读取并判定有效卡片，避免逐日反复计算整份卡片的过期状态，
  // latestEffectiveCard，四周五十多次，一轮卡片维护闷跑 13–14 分钟、把折叠堵在后面。和月卡一样只读一次。
  let latestEffectiveDay = null;
  const effectiveDay = (dayKey) => {
    if (!latestEffectiveDay) {
      latestEffectiveDay = new Map();
      for (const card of ports.store.effectiveCards()) {
        if (card.cardType !== 'day') continue;
        const prior = latestEffectiveDay.get(card.period.key);
        if (!prior || Number(card.version) > Number(prior.version)) latestEffectiveDay.set(card.period.key, card);
      }
    }
    return latestEffectiveDay.get(dayKey) || null;
  };
  for (const weekKey of weekKeys) {
    const weekSources = sources.filter((source) => weekKeyForDay(source.dayKey) === weekKey);
    if (!weekSources.length) continue;
    const dayKeys = unique(weekSources.map((source) => source.dayKey)).sort();
    // 这一周还有日卡排在补写清单里，等日卡都补完再写周卡，不然每补一天就重写一遍
    if (!only && dayKeys.some((dayKey) => ports._awaitedDayBackfill().has(dayKey))) continue;
    const dayCards = dayKeys
      .map((dayKey) => effectiveDay(dayKey))
      .filter(Boolean);
    const allDaysCovered = dayKeys.every((dayKey) => {
      const daySources = weekSources.filter((source) => source.dayKey === dayKey);
      const card = effectiveDay(dayKey);
      return card
        && card.policy === ports.policy
        && ports.store.uncoveredSourceIds('day', dayKey, daySources.map((source) => source.id)).length === 0;
    });
    const period = weekPeriod(weekKey, ports.memoryPolicy.time);
    if (!allDaysCovered) {
      ports._recordPending('week', period, weekSources.map((source) => source.id), 'day-cards-pending');
      continue;
    }
    const sourceIds = dayCards.map((card) => card.id);
    const previous = ports.store.latestCard('week', weekKey);
    if (
      !only
      && previous
      && !ports.store.isCardStale(previous)
      && previous.policy === ports.policy
      && ports.store.uncoveredSourceIds('week', weekKey, sourceIds).length === 0
    ) continue;
    if (ports.policy === 'pending') {
      ports._recordPending('week', period, sourceIds, 'policy-pending');
      return { status: 'policy-pending', cardType: 'week', periodKey: weekKey };
    }
    if (ports._retryBlocked('week', weekKey, sourceIds, nowMs)) continue;
    if (!only && previous && !ports._periodRewriteDue(previous, dayCards, nowMs, period)) {
      ports._recordPending('week', period, sourceIds, 'day-cards-fresh');
      continue;
    }
    try {
      // 周卡材料附本周事件卡索引（编号+标题，正文不重复带——日卡里已有叙述）
      const weekEvents = ports.eventCards
        ? ports.eventCards.eventsTouchingSpan(period.startAt, period.endAt)
        : [];
      const generated = await ports._generate({
        cardType: 'week',
        period,
        inputs: [
          // 日卡有详细版时周卡从详细版取材（简要版是摘要，再压一层会丢事）。
          ...dayCards.map((card) => {
            const detailedText = ports._detailedDayText(card);
            return {
              id: card.id,
              text: detailedText
                ? `【${card.period.key} 日卡详细版，### n. 就是「详n」】\n${detailedText}`
                : `【${card.period.key} 日卡（旧单版，没有详n编号）】\n${card.content}`,
            };
          }),
          ...(weekEvents.length ? [{
            id: 'event-index',
            text: `本周事件卡索引：\n${weekEvents.map((e) => `【${e.eventId}】${e.title}`).join('\n')}`,
          }] : []),
          ...(only ? [] : ports._followupInput()),
        ],
        sourceIds,
        writer: ports._periodWriter(),
        contract: ports._periodWriter() ? PERIOD_INDEX_CONTRACT : '',
        // 称谓残留只定点替换，避免为少量词重新传送整期原料并生成整张卡。
        addressRewrite: false,
      });
      const result = ports.store.appendCardWithHubCandidate({
        cardType: 'week',
        period,
        sourceIds,
        content: generated.content,
        generationRoutes: generated.generationRoutes,
        userAddressPolicy: generated.userAddressPolicy,
        provenance: aggregateProvenance(dayCards),
        policy: ports.policy,
      });
      return { status: result.duplicate ? 'duplicate' : 'generated', card: result.card };
    } catch (error) {
        if (error?.code === 'HELPER_QUOTA_WAIT') throw error;
      ports._recordPending(
        'week',
        period,
        sourceIds,
        'generation-failed',
        error.message,
        new Date(nowMs + 60 * 60 * 1000).toISOString(),
      );
      ports.invokeLog(`[memory] 周卡 ${weekKey} 生成失败，继续退回日卡/原摘要：${diagnosticError(error)}`);
      return { status: 'failed', cardType: 'week', periodKey: weekKey };
    }
  }
  return { status: 'idle' };
}

// 月卡材料取自本自然月的
// 每一天的日卡+当月事件索引，不再经过周卡（周卡已是日卡的摘要，再压一层多丢多错；
// 按周一归属收周还会吞进下月、漏掉月初）。结算条件：月份已完整过去，且本月每个有
// 来源的日子都有本 policy 的日卡且覆盖齐；缺一天就 pending，不产半月卡。
async function settleMonth(ports, sources, nowMs, only = null) {
  const currentMonth = operationalDayKey(nowMs, ports.memoryPolicy.time).slice(0, 7);
  // effectiveCards() 每次都要把全部卡片文件读一遍；一个月三十天逐天调
  // latestEffectiveCard 会让一次结算跑好几分钟、把折叠也堵住。这里只读一次。
  const latestEffectiveDay = new Map();
  for (const card of ports.store.effectiveCards()) {
    if (card.cardType !== 'day') continue;
    const prior = latestEffectiveDay.get(card.period.key);
    if (!prior || Number(card.version) > Number(prior.version)) latestEffectiveDay.set(card.period.key, card);
  }
  const monthKeys = only ? [only] : unique([...latestEffectiveDay.keys()].map((dayKey) => String(dayKey).slice(0, 7)))
    .filter((monthKey) => monthKey < currentMonth && monthKey >= MONTH_FROM_DAY_CARDS_SINCE)
    .sort().reverse();
  for (const monthKey of monthKeys) {
    const expectedDays = monthDayKeys(monthKey).filter(
      (dayKey) => sources.some((source) => source.dayKey === dayKey)
        || latestEffectiveDay.has(dayKey),
    );
    if (!expectedDays.length) continue;
    if (!only && expectedDays.some((dayKey) => ports._awaitedDayBackfill().has(dayKey))) continue;
    const period = monthPeriod(monthKey, ports.memoryPolicy.time);
    const dayCards = expectedDays
      .map((dayKey) => latestEffectiveDay.get(dayKey))
      .filter(Boolean);
    const monthSourceIds = sources
      .filter((source) => String(source.dayKey || '').slice(0, 7) === monthKey)
      .map((source) => source.id);
    const allDaysCovered = expectedDays.every((dayKey) => {
      const card = latestEffectiveDay.get(dayKey);
      if (!card || card.policy !== ports.policy) return false;
      const daySourceIds = sources.filter((source) => source.dayKey === dayKey).map((source) => source.id);
      return ports.store.uncoveredSourceIds('day', dayKey, daySourceIds).length === 0;
    });
    if (!allDaysCovered) {
      ports._recordPending('month', period, monthSourceIds, 'day-cards-pending');
      continue;
    }
    const sourceIds = dayCards.map((card) => card.id);
    const previous = ports.store.latestCard('month', monthKey);
    if (
      !only
      && previous
      && !ports.store.isCardStale(previous)
      && previous.policy === ports.policy
      && ports.store.uncoveredSourceIds('month', monthKey, sourceIds).length === 0
    ) continue;
    if (ports.policy === 'pending') {
      ports._recordPending('month', period, sourceIds, 'policy-pending');
      return { status: 'policy-pending', cardType: 'month', periodKey: monthKey };
    }
    if (ports._retryBlocked('month', monthKey, sourceIds, nowMs)) continue;
    if (!only && previous && !ports._periodRewriteDue(previous, dayCards, nowMs, period)) {
      ports._recordPending('month', period, sourceIds, 'day-cards-fresh');
      continue;
    }
    try {
      const monthEvents = ports.eventCards
        ? ports.eventCards.eventsTouchingSpan(period.startAt, period.endAt)
        : [];
      const generated = await ports._generate({
        cardType: 'month',
        period,
        inputs: [
          // 月卡从简要版取材：三十天详细版合起来约四十万字，装不下；简要版每件事都在、
          // 句末带详细版引用标识。月卡保留出处，角色可按出处查看当日细节。
          ...dayCards.map((card) => ({
            id: card.id,
            text: card.detailedRef
              ? `【${card.period.key} 日卡简要版，（详n）指那天详细版第 n 节】\n${ports._briefDayText(card)}`
              : `【${card.period.key} 日卡（旧单版，没有详n编号）】\n${card.content}`,
          })),
          ...(monthEvents.length ? [{
            id: 'event-index',
            text: `当月事件卡索引：\n${monthEvents.map((e) => `【${e.eventId}】${e.title}`).join('\n')}`,
          }] : []),
          ...(only ? [] : ports._followupInput()),
        ],
        sourceIds,
        writer: ports._periodWriter(),
        contract: ports._periodWriter() ? PERIOD_INDEX_CONTRACT : '',
        addressRewrite: false,
      });
      const result = ports.store.appendCardWithHubCandidate({
        cardType: 'month',
        period,
        sourceIds,
        content: generated.content,
        generationRoutes: generated.generationRoutes,
        userAddressPolicy: generated.userAddressPolicy,
        provenance: aggregateProvenance(dayCards),
        policy: ports.policy,
      });
      return { status: result.duplicate ? 'duplicate' : 'generated', card: result.card };
    } catch (error) {
        if (error?.code === 'HELPER_QUOTA_WAIT') throw error;
      ports._recordPending(
        'month',
        period,
        sourceIds,
        'generation-failed',
        error.message,
        new Date(nowMs + 60 * 60 * 1000).toISOString(),
      );
      ports.invokeLog(`[memory] 月卡 ${monthKey} 生成失败，继续退回周卡：${diagnosticError(error)}`);
      return { status: 'failed', cardType: 'month', periodKey: monthKey };
    }
  }
  return { status: 'idle' };
}

module.exports = { dependencies, followupInput, periodWriter, settleWeek, settleMonth };

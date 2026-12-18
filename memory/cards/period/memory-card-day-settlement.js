// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const { aggregateProvenance } = require("../../context/memory-context-compiler.js");
const {
  addDays,
  dayPeriod,
  operationalDayKey,
  shouldSettleDay,
} = require("../../../core/history/memory-time.js");
const { DEGRADED_RETRY_MS, unique } = require('./memory-card-contracts.js');

const managerPorts = new WeakMap();

function dependencies(manager) {
  if (managerPorts.has(manager)) return managerPorts.get(manager);
  const ports = {
    get eventsInSeparateWorker() { return manager.eventsInSeparateWorker; },
    get memoryPolicy() { return manager.memoryPolicy; },
    _pendingDayBackfill: (...args) => manager._pendingDayBackfill(...args),
    get eventCards() { return manager.eventCards; },
    _settleEventsForDay: (...args) => manager._settleEventsForDay(...args),
    get store() { return manager.store; },
    get policy() { return manager.policy; },
    _degradedRewriteDue: (...args) => manager._degradedRewriteDue(...args),
    _recordPending: (...args) => manager._recordPending(...args),
    get _nextWakeAt() { return manager._nextWakeAt; },
    set _nextWakeAt(value) { manager._nextWakeAt = value; },
    _retryBlocked: (...args) => manager._retryBlocked(...args),
    get solCardWriter() { return manager.solCardWriter; },
    _mergeLateIntoDay: (...args) => manager._mergeLateIntoDay(...args),
    invokeLog: (...args) => manager.log(...args),
    _generateDayCardWithSol: (...args) => manager._generateDayCardWithSol(...args),
    get cardWriterName() { return manager.cardWriterName; },
    get _degradedAttempts() { return manager._degradedAttempts; },
    set _degradedAttempts(value) { manager._degradedAttempts = value; },
    _generate: (...args) => manager._generate(...args),
  };
  managerPorts.set(manager, ports);
  return ports;
}

async function settleDay(ports, sources, nowMs, maxEvents = Infinity, only = null) {
  // 事件层走独立进程时，卡片这一侧等同 maxEvents=0，并且下面的「事件后补→作废日卡」
  // 与「日卡拿事件卡当材料」两处也一并跳过。
  const eventsDecoupled = ports.eventsInSeparateWorker;
  if (eventsDecoupled) maxEvents = 0;
  const today = operationalDayKey(nowMs, ports.memoryPolicy.time);
  const earliest = addDays(today, -42);
  const days = only ? [only] : unique(sources.map((source) => source.dayKey))
    .filter((dayKey) => dayKey < today && dayKey >= earliest)
    .sort()
    .reverse();
  const previousDay = addDays(today, -1);
  const latestGlobalSource = sources.at(-1) || null;

  const backfillDays = only ? new Set() : ports._pendingDayBackfill();
  for (const dayKey of days) {
    // 补写清单里的日子只由补写路径用 Sol 写，正常流程不去抢（不然失败一次就被 Opus 接走）
    if (backfillDays.has(dayKey)) continue;
    const daySources = sources.filter((source) => source.dayKey === dayKey);
    const sourceIds = daySources.map((source) => source.id);
    // A partial event pass may have produced a day card already. Repair only
    // persisted missing plan items; a newly repaired event invalidates that
    // day's derived card so its [EVT] references can be regenerated.
    const pendingPlan = ports.eventCards?.latestPlan(dayKey);
    if (maxEvents !== 0 && pendingPlan && ports.eventCards.missingPlanItems(pendingPlan).length) {
      const before = ports.eventCards.effectiveEvents().filter((event) => event.dayKeys.includes(dayKey)).length;
      const after = await ports._settleEventsForDay(dayKey, daySources, nowMs, maxEvents);
      if (after.length > before
        && !ports.eventCards.missingPlanItems(pendingPlan).length
        && ports.store.latestCard('day', dayKey)) {
        ports.store.recordCoverage({
          cardType: 'day', period: dayPeriod(dayKey, ports.memoryPolicy.time), sourceIds,
          status: 'invalidated', reason: 'event-plan-repaired',
        });
      }
      if (after.progressed) return { status: 'event-progress', periodKey: dayKey };
    }
    const previous = ports.store.latestCard('day', dayKey);
    if (!eventsDecoupled && Number.isFinite(maxEvents) && pendingPlan && previous
      && !ports.eventCards.missingPlanItems(pendingPlan).length
      && ports.eventCards.effectiveEvents().some((event) => event.dayKeys.includes(dayKey)
        && Date.parse(event.createdAt) > Date.parse(previous.createdAt))) {
      ports.store.recordCoverage({ cardType: 'day', period: previous.period, sourceIds,
        status: 'invalidated', reason: 'event-plan-repaired' });
    }
    const previousIsStale = previous ? ports.store.isCardStale(previous) : false;
    const uncovered = ports.store.uncoveredSourceIds('day', dayKey, sourceIds);
    if (previous && !previousIsStale && !uncovered.length && previous.policy === ports.policy
      && !ports._degradedRewriteDue(previous, nowMs)) continue;
    const settlement = shouldSettleDay(dayKey, {
      now: nowMs,
      // 能否结算只看这一天自己的场景散没散。原先紧邻今天的那一天改用全局
      // 最新来源判断，本意是别切断跨过 06:00 仍在继续的场景，但副作用是：
      // Using the global latest source here would postpone yesterday's card
      // whenever the owner keeps talking today, leaving a large raw fallback
      // in active context until the forced boundary.
      lastSourceAt: daySources.at(-1)?.endAt || null,
      // 承接标记仍看切卡这一刻整体对话是否还在进行：被迫切断时下一张卡要
      // 知道场景没有自然结束。这一条与上面互不干扰。
      globalLastSourceAt: dayKey === previousDay
        ? latestGlobalSource?.endAt || null
        : null,
      timePolicy: ports.memoryPolicy.time,
    });
    const period = dayPeriod(dayKey, ports.memoryPolicy.time);
    if (!settlement.eligible) {
      ports._recordPending('day', period, sourceIds, settlement.reason);
      if (Number.isFinite(settlement.wakeAt)) {
        ports._nextWakeAt = Math.min(ports._nextWakeAt ?? Infinity, settlement.wakeAt);
      }
      continue;
    }
    if (ports.policy === 'pending') {
      ports._recordPending('day', period, sourceIds, 'policy-pending');
      return { status: 'policy-pending', cardType: 'day', periodKey: dayKey };
    }
    if (ports._retryBlocked('day', dayKey, sourceIds, nowMs)) continue;
    try {
      const carryoverFromPrevious = Boolean(
        ports.store.latestCard('day', addDays(dayKey, -1))?.carryover,
      );
      // 事件层先行：拆事件→逐事件写卡（逐字证据从 transcript 取回）。
      // 失败只降级——日卡仍以摘要为料，绝不因事件层空手而缺一天。
      const dayEvents = eventsDecoupled
        ? []
        : maxEvents === 0
          ? (ports.eventCards?.effectiveEvents().filter((event) => event.dayKeys.includes(dayKey)) || [])
          : await ports._settleEventsForDay(dayKey, daySources, nowMs, maxEvents);
      if (dayEvents.progressed) return { status: 'event-progress', periodKey: dayKey };
      let generated;
      let degradedFrom = null;
      const lateIds = previous && !previousIsStale && previous.policy === ports.policy ? uncovered : [];
      if (ports.solCardWriter && lateIds.length && lateIds.length < sourceIds.length) {
        try {
          generated = await ports._mergeLateIntoDay({
            previous, dayKey, period, daySources, sourceIds, lateIds, carryover: carryoverFromPrevious,
          });
        } catch (error) {
          if (error?.code === 'HELPER_QUOTA_WAIT') throw error;
          ports.invokeLog(`[memory] 日卡 ${dayKey} 晚到合并失败，改为整张重写：${diagnosticError(error)}`);
          generated = null;
        }
      }
      if (!generated && ports.solCardWriter) {
        try {
          generated = await ports._generateDayCardWithSol({
            dayKey, period, daySources, sourceIds, carryover: carryoverFromPrevious,
          });
        } catch (error) {
          if (error?.code === 'HELPER_QUOTA_WAIT') throw error;
          // Sol 挂了（订阅限额、登录失效、超时）也不能让这一天没有卡、整天原料裸塞——
          // 退回原来的单版日卡，路由里如实记下是谁写的。
          ports.invokeLog(`[memory] ⚠️ 日卡 ${dayKey} ${ports.cardWriterName} 两版失败，退回单版日卡：${diagnosticError(error)}`);
          generated = null;
          degradedFrom = ports.cardWriterName;
        }
      }
      if (!generated) {
        // 已经有一张退化单版、这次只是写手还没回来，就留着它，别再写一张同样退化的。
        if (degradedFrom && previous?.degraded && !previousIsStale && !uncovered.length) {
          ports.invokeLog(`[memory] 日卡 ${dayKey} 写手仍不可用，保留已有单版，半小时后再试`);
          (ports._degradedAttempts ||= new Map()).set(dayKey, nowMs);
          ports._nextWakeAt = Math.min(ports._nextWakeAt ?? Infinity, nowMs + DEGRADED_RETRY_MS);
          continue;
        }
        generated = await ports._generate({
          cardType: 'day',
          period,
          inputs: daySources,
          sourceIds,
          carryover: carryoverFromPrevious,
          events: dayEvents,
        });
      }
      const result = ports.store.appendCardWithHubCandidate({
        cardType: 'day',
        period,
        sourceIds,
        content: generated.content,
        generationRoutes: generated.generationRoutes,
        userAddressPolicy: generated.userAddressPolicy,
        provenance: aggregateProvenance(daySources),
        carryover: settlement.carryover,
        policy: ports.policy,
        detailedRef: generated.detailedRef || null,
        degraded: degradedFrom ? { writer: degradedFrom, at: new Date(nowMs).toISOString() } : null,
      });
      return { status: result.duplicate ? 'duplicate' : 'generated', card: result.card };
    } catch (error) {
        if (error?.code === 'HELPER_QUOTA_WAIT') throw error;
      ports._recordPending(
        'day',
        period,
        sourceIds,
        'generation-failed',
        error.message,
        new Date(nowMs + 30 * 60 * 1000).toISOString(),
      );
      ports.invokeLog(`[memory] 日卡 ${dayKey} 生成失败，继续全量携带来源：${diagnosticError(error)}`);
      // 失败后原来要等下一次折叠才会再试；现在排一个 30 分钟后的醒来任务。
      ports._nextWakeAt = Math.min(ports._nextWakeAt ?? Infinity, nowMs + 30 * 60 * 1000);
      return { status: 'failed', cardType: 'day', periodKey: dayKey };
    }
  }
  return null;
}

module.exports = { dependencies, settleDay };

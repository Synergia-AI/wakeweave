// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const path = require('node:path');
const { MemoryCardStore, sourceDigest } = require("./memory-card-store.js");
const { DEFAULT_MAX_BYTES: DEFAULT_MANIFEST_MAX_BYTES, DEFAULT_MAX_RECORDS: DEFAULT_MANIFEST_MAX_RECORDS } = require("../../../core/durable/compile-manifest-journal.js");
const { normalizeMemoryPolicy } = require("../../../core/config/memory-policy.js");
const { EventCardStore } = require("../event/event-card-store.js");
const { addDays, operationalDayKey, shouldSettleDay } = require("../../../core/history/memory-time.js");
const {
  VALID_POLICIES,
  withCharacterRoster,
  EVENT_WORKER_NEW_PLANS_SINCE,
  CARRYOVER_MARKER,
  MIN_CARD_OUTPUT_CHARS,
  unique,
  cardTextFromResponse,
  disallowedCardUserNames,
  stripGeneratedCardHeading,
  policyRule,
} = require('./memory-card-contracts.js');
const context = require('../../context/memory-card-context.js');
const writer = require('./memory-card-writer.js');
const planner = require('../event/memory-card-event-planning.js');
const events = require('../event/memory-card-event-writing.js');
const daily = require('./memory-card-day-composition.js');
const brief = require('./memory-card-today-brief.js');
const daySettlement = require('./memory-card-day-settlement.js');
const { recoverSettledCard } = require('./card-settlement-effect.js');
const { cardSettlementEffect } = require('../../../core/transport/card-writer-resume.js');
const periods = require('./memory-card-period-settlement.js');
const backfill = require('./memory-card-backfill.js');

class MemoryCardManager {
  constructor({
    history,
    foldLogDir,
    directory,
    generateCard,
    policy = 'pending',
    autoGenerate = true,
    tokenBudget = 180_000,
    recentWeekCount = 4,
    estimateTokens,
    manifestMaxRecords = DEFAULT_MANIFEST_MAX_RECORDS,
    manifestMaxBytes = DEFAULT_MANIFEST_MAX_BYTES,
    // 最短长度硬门，缺省 200（见 MIN_CARD_OUTPUT_CHARS）。只给测试机制的探针用，
    // 不接 config.json——生产永远是缺省值。
    minCardOutputChars = MIN_CARD_OUTPUT_CHARS,
    transcriptFile = null,
    searchEventHistory = null,
    memoryPolicy = {},
    sanitizeSummary = undefined,
    renderOwnerForContext = undefined,
    normalizeLegacyOwnerAddressForContext = undefined,
    eventsInSeparateWorker = false,
    characterRoster = '',
    solCardWriter = null,
    // 允许按卡种选择写手，避免擅长日卡的写手生成无法压进周卡预算的内容。
    periodCardWriter = null,
    // 当天临时简要版可用独立写手，失败或不可用时退回 generateCard。
    todayBriefWriter = null,
    currentFollowups = null,
    // 日卡两版与周期卡的写手标签仅用于日志。
    cardWriterName = 'Sol',
    now = () => Date.now(),
    log = console.log,
  } = {}) {
    if (!history) throw new Error('MemoryCardManager 缺少 history');
    if (!directory) throw new Error('MemoryCardManager 缺少 directory');
    if (!VALID_POLICIES.has(policy)) throw new Error(`未知 memory card policy：${policy}`);
    this.history = history;
    this.foldLogDir = foldLogDir ? path.resolve(foldLogDir) : null;
    this.memoryPolicy = normalizeMemoryPolicy(memoryPolicy);
    this.store = new MemoryCardStore({
      directory,
      foldLogDir: this.foldLogDir,
      memoryPolicy: this.memoryPolicy,
      log,
    });
    this.manifestFile = path.join(path.resolve(directory), 'compile-manifests.jsonl');
    // 从生成出口统一附人物表，避免新增写卡路径漏掉人物资料，
    // 日周月卡、拆事件、选片、写事件卡、修引文都带上，以后新增的提示也不会漏。
    const roster = String(characterRoster || '').trim();
    this.characterRoster = roster;
    // Sol 写卡（日卡两版）：solCardWriter(messages, meta, { effort })；同样附人物表。
    // 「还欠着」事项账当前状态（followup-ledger.js）；周卡月卡直接读它，不从日卡抄旧的未收尾。
    this.currentFollowups = typeof currentFollowups === 'function' ? currentFollowups : null;
    this.cardWriterName = String(cardWriterName || 'Sol');
    this.solCardWriter = typeof solCardWriter === 'function'
      ? (messages, meta, options) => solCardWriter(roster ? withCharacterRoster(messages, roster) : messages, meta, options)
      : null;
    this.todayBriefWriter = typeof todayBriefWriter === 'function'
      ? (messages, meta) => todayBriefWriter(roster ? withCharacterRoster(messages, roster) : messages, meta, { effort: 'low' })
      : null;
    this.periodCardWriter = typeof periodCardWriter === 'function'
      ? (messages, meta, options) => periodCardWriter(roster ? withCharacterRoster(messages, roster) : messages, meta, options)
      : null;
    this.generateCard = typeof generateCard === 'function'
      ? (roster ? (messages, ...args) => generateCard(withCharacterRoster(messages, roster), ...args) : generateCard)
      : null;
    this.policy = policy;
    this.autoGenerate = Boolean(autoGenerate);
    this.tokenBudget = Math.max(1, Number(tokenBudget) || 180_000);
    this.recentWeekCount = Math.max(1, Number(recentWeekCount) || 4);
    this.estimateTokens = typeof estimateTokens === 'function' ? estimateTokens : undefined;
    this.manifestMaxRecords = Math.max(1, Number(manifestMaxRecords) || DEFAULT_MANIFEST_MAX_RECORDS);
    this.manifestMaxBytes = Math.max(1024, Number(manifestMaxBytes) || DEFAULT_MANIFEST_MAX_BYTES);
    this.minCardOutputChars = Number.isFinite(Number(minCardOutputChars))
      ? Math.max(0, Math.trunc(Number(minCardOutputChars)))
      : MIN_CARD_OUTPUT_CHARS;
    // 事件卡只从 transcriptFile 取逐字证据。没有逐字来源时禁用事件层，以免摘要冒充引语。
    this.transcriptFile = transcriptFile ? path.resolve(String(transcriptFile)) : null;
    // 检索服务发现可能的前身和范围，逐字引文仍只来自 transcript。
    this.searchEventHistory = typeof searchEventHistory === 'function' ? searchEventHistory : null;
    this.eventCards = this.transcriptFile
      ? new EventCardStore({ directory: path.resolve(directory), now, log })
      : null;
    // 事件卡独立运行，避免拖慢折叠和周期卡。启用后 maintainOne 不拆或写事件卡，事件补写也不触发日卡作废。
    // 独立事件 worker 通过 maintainEventsOne() 推进事件卡。compile() 只在日卡末尾附事件编号目录，不把事件卡作原料。
    this.eventsInSeparateWorker = Boolean(eventsInSeparateWorker);
    this.sanitizeSummary = typeof sanitizeSummary === 'function' ? sanitizeSummary : undefined;
    this.renderOwnerForContext = typeof renderOwnerForContext === 'function'
      ? renderOwnerForContext
      : undefined;
    this.normalizeLegacyOwnerAddressForContext = typeof normalizeLegacyOwnerAddressForContext === 'function'
      ? normalizeLegacyOwnerAddressForContext
      : undefined;
    this.now = now;
    this.log = log;
  }

  sources(...args) {
    return context.sources(context.dependencies(this), ...args);
  }

  _dayEventDirectory() {
    return context.dayEventDirectory(context.dependencies(this));
  }

  compile(...args) {
    return context.compile(context.dependencies(this), ...args);
  }

  _retryBlocked(cardType, periodKey, digestSourceIds, nowMs) {
    const coverage = this.store.latestCoverage(cardType, periodKey);
    if (!coverage?.nextRetryAt) return false;
    const sameSources = coverage.sourceDigest === sourceDigest(digestSourceIds);
    return sameSources && new Date(coverage.nextRetryAt).getTime() > nowMs;
  }

  _recordPending(cardType, period, sourceIds, reason, error = null, nextRetryAt = null) {
    return this.store.recordCoverage({
      cardType,
      period,
      sourceIds,
      status: 'card_pending',
      reason,
      error,
      nextRetryAt,
    });
  }

  async _rewriteOverlongCard(...args) {
    return writer.rewriteOverlongCard(writer.dependencies(this), ...args);
  }

  async _squeezeBySections(...args) {
    return writer.squeezeBySections(writer.dependencies(this), ...args);
  }

  async _completeGeneratedCard(messages, generationMeta, kind, ...args) {
    return writer.completeGeneratedCard(writer.dependencies(this), messages, generationMeta, kind, ...args);
  }

  async _generate(...args) {
    return writer.generate(writer.dependencies(this), ...args);
  }

  async _generateEventPlan(dayKey, daySources, ...args) {
    return planner.generateEventPlan(planner.dependencies(this), dayKey, daySources, ...args);
  }

  async _searchEventHistory(...args) {
    return planner.searchEventHistory(planner.dependencies(this), ...args);
  }

  async _selectEventTurns(event, turns, related, ...args) {
    return planner.selectEventTurns(planner.dependencies(this), event, turns, related, ...args);
  }

  async _generateEventCard(dayKey, event, daySources, ...args) {
    return events.generateEventCard(events.dependencies(this), dayKey, event, daySources, ...args);
  }

  async _settleEventsForDay(dayKey, daySources, ...args) {
    return events.settleEventsForDay(events.dependencies(this), dayKey, daySources, ...args);
  }

  invalidateCards(targets, reason = 'operator-requested-regeneration') {
    if (!Array.isArray(targets) || targets.length < 1 || targets.length > 16) {
      throw new Error('memory card 重建目标必须是 1-16 项数组');
    }
    const normalized = unique(targets).map((target) => {
      const match = String(target).match(/^(?:(day|week):(\d{4}-\d{2}-\d{2})|(month):(\d{4}-\d{2}))$/);
      if (!match) throw new Error(`无效 memory card target：${target}`);
      return match[3]
        ? { cardType: match[3], periodKey: match[4] }
        : { cardType: match[1], periodKey: match[2] };
    });
    const safeReason = String(reason || 'operator-requested-regeneration').trim().slice(0, 200);
    return normalized.map(({ cardType, periodKey }) => {
      const card = this.store.latestCard(cardType, periodKey);
      if (!card) throw new Error(`memory card 不存在：${cardType}:${periodKey}`);
      this.store.recordCoverage({
        cardType,
        period: card.period,
        sourceIds: card.sourceIds,
        status: 'invalidated',
        cardId: card.id,
        reason: safeReason,
        keepUntilReplaced: true,
      });
      return {
        id: `${cardType}:${periodKey}`,
        cardId: card.id,
        version: card.version,
        status: 'invalidated',
      };
    });
  }

  async _generateDayCardWithSol(...args) {
    return daily.generateDayCardWithSol(daily.dependencies(this), ...args);
  }

  async _mergeLateIntoDay(...args) {
    return daily.mergeLateIntoDay(daily.dependencies(this), ...args);
  }

  async _finishDayFromDetailed(...args) {
    return daily.finishDayFromDetailed(daily.dependencies(this), ...args);
  }

  async _fillDayCoverageGaps(...args) {
    return daily.fillDayCoverageGaps(daily.dependencies(this), ...args);
  }

  _briefDayText(card) {
    return daily.briefDayText(daily.dependencies(this), card);
  }

  _canonicalEventRefs(text) {
    return context.canonicalEventRefs(context.dependencies(this), text);
  }

  _todayBriefFile(dayKey) {
    return brief.todayBriefFile(brief.dependencies(this), dayKey);
  }

  _todayBriefSegments(dayKey) {
    return brief.todayBriefSegments(brief.dependencies(this), dayKey);
  }

  async _settleTodayBrief(sources, nowMs) {
    return brief.settleTodayBrief(brief.dependencies(this), sources, nowMs);
  }

  _followupInput() {
    return periods.followupInput(periods.dependencies(this));
  }

  _periodWriter() {
    return periods.periodWriter(periods.dependencies(this));
  }

  _writeDetailedDay(dayKey, text, ...args) {
    return daily.writeDetailedDay(daily.dependencies(this), dayKey, text, ...args);
  }

  _detailedDayText(card) {
    return daily.detailedDayText(daily.dependencies(this), card);
  }

  async _settleDay(sources, nowMs, ...args) {
    return daySettlement.settleDay(daySettlement.dependencies(this), sources, nowMs, ...args);
  }

  async _settleWeek(sources, nowMs, ...args) {
    return periods.settleWeek(periods.dependencies(this), sources, nowMs, ...args);
  }

  async _settleMonth(sources, nowMs, ...args) {
    return periods.settleMonth(periods.dependencies(this), sources, nowMs, ...args);
  }


  // 独立事件进程的入口每轮最多推进 maxEvents 张事件卡，
  // 只写事件索引/事件卡，不碰日周月卡。新的事件计划只给 newPlansSince 及之后、且
  // 场景已散（与日卡同一结算条件）的日子开；更早的日子只续做已有计划，不做历史
  // 批量回填。
  async maintainEventsOne({ maxEvents = 1, newPlansSince = EVENT_WORKER_NEW_PLANS_SINCE, ...controls } = {}) {
    const { signal } = controls;
    signal?.throwIfAborted();
    if (!this.eventCards || !this.generateCard) return { status: 'disabled' };
    const nowMs = new Date(this.now()).getTime();
    const sources = this.sources();
    const today = operationalDayKey(nowMs, this.memoryPolicy.time);
    const earliest = addDays(today, -42);
    const previousDay = addDays(today, -1);
    // 按旧到新的顺序推进事件卡。补历史时若先写较新卡，它无法接上尚未生成的前身。
    const days = unique(sources.map((source) => source.dayKey))
      .filter((dayKey) => dayKey < today && dayKey >= earliest)
      .sort();
    for (const dayKey of days) {
      const daySources = sources.filter((source) => source.dayKey === dayKey);
      const plan = this.eventCards.latestPlan(dayKey);
      if (plan) {
        if (!this.eventCards.missingPlanItems(plan).length) continue;
      } else {
        if (dayKey < newPlansSince) continue;
        const settlement = shouldSettleDay(dayKey, {
          now: nowMs,
          lastSourceAt: daySources.at(-1)?.endAt || null,
          globalLastSourceAt: dayKey === previousDay ? sources.at(-1)?.endAt || null : null,
          timePolicy: this.memoryPolicy.time,
        });
        if (!settlement.eligible) continue;
      }
      const result = await this._settleEventsForDay(dayKey, daySources, nowMs, maxEvents, controls);
      if (result.progressed) return { status: 'event-progress', periodKey: dayKey };
    }
    return { status: 'idle' };
  }


  // 这一轮里因为「场景太近」暂缓的日卡，最早什么时候该回来，随结果带给 worker，
  // 由它排一个到点才可领取的卡片任务。不依赖下一次聊天或折叠碰巧把卡片带起来。
  async maintainOne(options = {}) {
    this._nextWakeAt = null;
    this._inMaintainPass = true;
    this._pendingDayBackfillCache = null;
    let result;
    try {
      const settlement = cardSettlementEffect();
      if (settlement) settlement.wakeTime = () => this._nextWakeAt;
      result = recoverSettledCard(this.store, key => this._todayBriefFile(key))
        || await this._maintainOnce(options);
    } finally {
      this._inMaintainPass = false;
      this._pendingDayBackfillCache = null;
    }
    if (!Number.isFinite(this._nextWakeAt) || !result || typeof result !== 'object') return result;
    return { ...result, nextWakeAt: this._nextWakeAt };
  }

  async _maintainOnce({ maxEvents = Infinity } = {}) {
    if (!this.autoGenerate) return { status: 'disabled' };
    const recoveredCandidates = this.store.recoverPendingHubCandidates();
    if (recoveredCandidates) return { status: 'candidate-recovered', count: recoveredCandidates };
    const nowMs = new Date(this.now()).getTime();
    const sources = this.sources();
    // The worker already checkpoints after each call. Give daily coverage its
    // own first slot; pending events live in the existing durable event plan.
    const bounded = Number.isFinite(maxEvents);
    const dayResult = await this._settleDay(sources, nowMs, bounded ? 0 : maxEvents);
    if (dayResult) return dayResult;
    const todayBrief = await this._settleTodayBrief(sources, nowMs);
    if (todayBrief) return todayBrief;
    // 启用独立事件进程后，旧日事件卡也走该进程，日卡维护不抢做。
    if (!this.eventsInSeparateWorker && bounded && maxEvents > 0 && this.eventCards && this.policy !== 'pending') {
      const today = operationalDayKey(nowMs, this.memoryPolicy.time);
      const earliest = addDays(today, -42);
      const days = unique(sources.map((source) => source.dayKey))
        .filter((day) => day < today && day >= earliest && this.store.latestCard('day', day))
        .sort().reverse();
      for (const day of days) {
        const events = await this._settleEventsForDay(day,
          sources.filter((source) => source.dayKey === day), nowMs, maxEvents);
        if (events.progressed) return { status: 'event-progress', periodKey: day };
      }
    }
    const weekResult = await this._settleWeek(sources, nowMs);
    if (weekResult && weekResult.status !== 'idle') return weekResult;
    const monthResult = await this._settleMonth(sources, nowMs);
    if (monthResult && monthResult.status !== 'idle') return monthResult;
    return (await this._settleBackfill(sources, nowMs)) || monthResult;
  }

  _backfillManifest() {
    return backfill.backfillManifest(backfill.dependencies(this));
  }

  _backfillTargets() {
    return backfill.backfillTargets(backfill.dependencies(this));
  }

  _backfillDone(cardType, periodKey) {
    return backfill.backfillDone(backfill.dependencies(this), cardType, periodKey);
  }

  _pendingDayBackfill() {
    return backfill.pendingDayBackfill(backfill.dependencies(this));
  }

  _degradedRewriteDue(card, nowMs) {
    return backfill.degradedRewriteDue(backfill.dependencies(this), card, nowMs);
  }

  _periodRewriteDue(previous, dayCards, nowMs, ...args) {
    return backfill.periodRewriteDue(backfill.dependencies(this), previous, dayCards, nowMs, ...args);
  }

  _awaitedDayBackfill() {
    return backfill.awaitedDayBackfill(backfill.dependencies(this));
  }

  async _settleBackfill(sources, nowMs) {
    return backfill.settleBackfill(backfill.dependencies(this), sources, nowMs);
  }
}

module.exports = {
  CARRYOVER_MARKER,
  MemoryCardManager,
  VALID_POLICIES,
  cardTextFromResponse,
  disallowedCardUserNames,
  policyRule,
  stripGeneratedCardHeading,
};

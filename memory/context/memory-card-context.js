// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const path = require('node:path');
const { compileMemoryContext } = require("./memory-context-compiler.js");
const { appendBoundedJsonl } = require("../../core/durable/compile-manifest-journal.js");
const { collectMemorySources } = require("../../core/history/memory-sources.js");
const { archivedSummarySourceIndex } = require("./archived-summary-source-index.js");
const { sanitizeDerivedMemoryText } = require("./control-plane-boundary.js");
const { operationalDayKey } = require("../../core/history/memory-time.js");
const { unique } = require('../cards/period/memory-card-contracts.js');

const managerPorts = new WeakMap();

function dependencies(manager) {
  if (managerPorts.has(manager)) return managerPorts.get(manager);
  const ports = {
    get history() { return manager.history; },
    get foldLogDir() { return manager.foldLogDir; },
    get memoryPolicy() { return manager.memoryPolicy; },
    get sanitizeSummary() { return manager.sanitizeSummary; },
    get renderOwnerForContext() { return manager.renderOwnerForContext; },
    get eventsInSeparateWorker() { return manager.eventsInSeparateWorker; },
    get eventCards() { return manager.eventCards; },
    get log() { return manager.log; },
    invokeLog: (...args) => manager.log(...args),
    sources: (...args) => manager.sources(...args),
    get store() { return manager.store; },
    _canonicalEventRefs: (...args) => manager._canonicalEventRefs(...args),
    invokeNow: (...args) => manager.now(...args),
    get tokenBudget() { return manager.tokenBudget; },
    get recentWeekCount() { return manager.recentWeekCount; },
    get normalizeLegacyOwnerAddressForContext() { return manager.normalizeLegacyOwnerAddressForContext; },
    get estimateTokens() { return manager.estimateTokens; },
    _dayEventDirectory: (...args) => manager._dayEventDirectory(...args),
    _todayBriefSegments: (...args) => manager._todayBriefSegments(...args),
    get manifestFile() { return manager.manifestFile; },
    get manifestMaxRecords() { return manager.manifestMaxRecords; },
    get manifestMaxBytes() { return manager.manifestMaxBytes; },
  };
  managerPorts.set(manager, ports);
  return ports;
}

function sources(ports, historyData = null) {
  const data = historyData || ports.history.getData();
  return collectMemorySources({
    foldLogDir: ports.foldLogDir,
    summaryHistory: data.summaryHistory || [],
    rounds: data.rounds || [],
    memoryPolicy: ports.memoryPolicy,
    sanitizeSummary: ports.sanitizeSummary,
    renderOwnerForContext: ports.renderOwnerForContext,
  });
}

// 日卡末尾的事件卡目录由程序附上，避免模型改写事件编号，
// 日卡正文，由这里按事件索引现查现挂。事件卡后补出来只是目录多一行，日卡正文不动。
// 只在事件层走独立进程时启用；旧日卡正文里已有的 [EVT-…] 照旧保留。
function dayEventDirectory(ports) {
  if (!ports.eventsInSeparateWorker || !ports.eventCards) return null;
  let events;
  try {
    events = ports.eventCards.effectiveEvents();
  } catch (error) {
    ports.invokeLog(`[memory] 读取事件索引失败，日卡目录本轮不附：${diagnosticError(error)}`);
    return null;
  }
  const byDay = new Map();
  for (const event of events) {
    for (const dayKey of event.dayKeys || []) {
      if (!byDay.has(dayKey)) byDay.set(dayKey, []);
      byDay.get(dayKey).push(event);
    }
  }
  return (dayKey) => {
    const list = (byDay.get(dayKey) || [])
      .slice()
      .sort((a, b) => String(a.eventId).localeCompare(String(b.eventId)));
    if (!list.length) return '';
    return '【当天事件卡目录】（细节、时间线和原话在事件卡里；用 recall_event(select=编号) 展开）\n'
      + list.map((event) => `- [${event.eventId}] ${event.title}`).join('\n');
  };
}

function compile(ports, {
  historyData = null,
  reservedTokens = 0,
  carriedSourceIds = [],
  request = {},
} = {}) {
  const sources = ports.sources(historyData);
  const cards = ports.store.contextCards()
    .map((card) => ({
      ...card,
      content: ports._canonicalEventRefs(sanitizeDerivedMemoryText(card.content)),
    }))
    .filter((card) => card.content);
  const archiveIndex = archivedSummarySourceIndex(
      ports.history.historyFile ? `${ports.history.historyFile}.summary-archive.jsonl` : null,
      { memoryPolicy: ports.memoryPolicy, sanitizeSummary: ports.sanitizeSummary,
        renderOwnerForContext: ports.renderOwnerForContext },
      ports.log,
  );
  const knownSourceIds = [...new Set([
    ...(typeof ports.history.knownMemorySourceIds === 'function'
      ? ports.history.knownMemorySourceIds()
      : []),
    ...archiveIndex.ids,
    ...ports.store.archivedSourceIds(),
  ])];
  const compiled = compileMemoryContext({
    cards,
    sources,
    knownSourceIds,
    now: ports.invokeNow(),
    tokenBudget: ports.tokenBudget,
    reservedTokens,
    recentWeekCount: ports.recentWeekCount,
    carriedSourceIds,
    memoryPolicy: ports.memoryPolicy,
    ...(ports.normalizeLegacyOwnerAddressForContext
      ? { normalizeLegacyOwnerAddressForContext: ports.normalizeLegacyOwnerAddressForContext }
      : {}),
    ...(ports.estimateTokens ? { estimateTokens: ports.estimateTokens } : {}),
    dayEventDirectory: ports._dayEventDirectory(),
    todayBrief: (() => {
      const today = operationalDayKey(new Date(ports.invokeNow()).getTime(), ports.memoryPolicy.time);
      const segments = ports._todayBriefSegments(today);
      if (!segments.length) return null;
      const foldLog = ports.foldLogDir ? path.join(ports.foldLogDir, `${today}.md`) : null;
      return {
        sourceIds: segments.flatMap((segment) => segment.sourceIds),
        text: `（这是今天还没结算的临时简要版，按时间分段；最近几次折叠在下面原样带着。`
          + (foldLog ? `每段对应的折叠原文在 ${foldLog}，可以用 read_file 读。` : '')
          + '明早正式日卡出来后它就作废。简要版没写到的，不代表没发生。）\n\n'
          + segments.map((segment) => segment.text).join('\n\n'),
      };
    })(),
  });
  compiled.manifest.archiveDiagnostics = { ...archiveIndex, ids: undefined };
  appendBoundedJsonl(ports.manifestFile, {
    type: 'memory-context-manifest',
    schema: 2,
    ...compiled.manifest,
    request: {
      trustZone: request.trustZone || null,
      chatId: request.chatId || null,
      causalIds: unique(request.causalIds),
    },
  }, {
    maxRecords: ports.manifestMaxRecords,
    maxBytes: ports.manifestMaxBytes,
  });
  if (compiled.manifest.missingRequiredIds.length) {
    ports.invokeLog(`[memory] 编译清单发现 ${compiled.manifest.missingRequiredIds.length} 个缺失来源，已保留清单供审计`);
  }
  if (compiled.manifest.futureDatedSourceIds?.length) {
    ports.invokeLog(
      `[memory] ⚠️ ${compiled.manifest.futureDatedSourceIds.length} 条来源的日期落在未来，`
      + '已并入今天携带以免静默丢失，但时间戳本身需要排查：'
      + compiled.manifest.futureDatedSourceIds.join(', '),
    );
  }
  if (compiled.manifest.overBudget) {
    ports.invokeLog(`[memory] 上下文超过水位：${compiled.manifest.totalTokens}/${compiled.manifest.tokenBudget} tokens；未静默裁剪`);
  }
  return compiled;
}

// 称谓归一可能改到事件编号里的标题，模型也可能补全已截断的标题。用真实库中唯一的日期和序号前缀找回原编号，
// 按它找到唯一一张就换成原编号；找不到或不唯一就原样留着。
function canonicalEventRefs(ports, text) {
  if (!ports.eventCards || !text || !String(text).includes('[EVT-')) return text;
  let byPrefix;
  try {
    byPrefix = new Map();
    for (const record of ports.eventCards.revisions()) {
      if (record?.type !== 'event-card') continue;
      const match = String(record.eventId).match(/^(EVT-\d{8}-\d{2})-/);
      if (!match) continue;
      if (!byPrefix.has(match[1])) byPrefix.set(match[1], new Set());
      byPrefix.get(match[1]).add(record.eventId);
    }
  } catch (error) {
    ports.invokeLog(`[memory] 读事件编号失败，卡片编号不改：${diagnosticError(error)}`);
    return text;
  }
  return String(text).replace(/\[(EVT-\d{8}-\d{2})-([^\]\n]*)\]/g, (whole, prefix) => {
    const ids = byPrefix.get(prefix);
    return ids && ids.size === 1 ? `[${[...ids][0]}]` : whole;
  });
}

module.exports = { dependencies, sources, dayEventDirectory, compile, canonicalEventRefs };

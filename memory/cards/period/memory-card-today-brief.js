// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const fs = require('node:fs');
const path = require('node:path');
const { writeSettledCard } = require('./card-settlement-effect.js');
const { appendFsynced, readJsonl } = require('./memory-card-index-io.js');
const { normalizeCardUserAddress } = require("./memory-card-address.js");
const { assertNoControlPlaneArtifact, sanitizeDerivedMemoryText } = require("../../context/control-plane-boundary.js");
const { operationalDayKey } = require("../../../core/history/memory-time.js");
const {
  TODAY_BRIEF_TRIGGER_TOKENS,
  TODAY_KEEP_RAW_FOLDS,
  TODAY_SEGMENT_CONTRACT,
  TODAY_BRIEF_LIMIT,
  stripGeneratedCardHeading,
} = require('./memory-card-contracts.js');

const managerPorts = new WeakMap();

function dependencies(manager) {
  if (managerPorts.has(manager)) return managerPorts.get(manager);
  const ports = {
    get store() { return manager.store; },
    _todayBriefFile: (...args) => manager._todayBriefFile(...args),
    invokeLog: (...args) => manager.log(...args),
    get generateCard() { return manager.generateCard; },
    get memoryPolicy() { return manager.memoryPolicy; },
    _todayBriefSegments: (...args) => manager._todayBriefSegments(...args),
    get estimateTokens() { return manager.estimateTokens; },
    get policy() { return manager.policy; },
    get todayBriefWriter() { return manager.todayBriefWriter; },
    _completeGeneratedCard: (...args) => manager._completeGeneratedCard(...args),
    _rewriteOverlongCard: (...args) => manager._rewriteOverlongCard(...args),
    invokeNow: (...args) => manager.now(...args),
  };
  managerPorts.set(manager, ports);
  return ports;
}

function todayBriefFile(ports, dayKey) {
  return path.join(ports.store.directory, '今日临时简要版', `${dayKey}.jsonl`);
}

function todayBriefSegments(ports, dayKey) {
  try {
    return readJsonl(ports._todayBriefFile(dayKey))
      .filter((segment) => segment?.text && Array.isArray(segment.sourceIds));
  } catch (error) {
    if (error.code !== 'ENOENT') ports.invokeLog(`[memory] 读今天临时简要版失败：${diagnosticError(error)}`);
    return [];
  }
}

// 今天的折叠里，除了最近 TODAY_KEEP_RAW_FOLDS 次，还没被临时简要版覆盖的部分攒够
// TODAY_BRIEF_TRIGGER_TOKENS 就压一段。失败只记日志，上下文照旧带原文。
async function settleTodayBrief(ports, sources, nowMs) {
  if (!ports.generateCard) return null;
  const today = operationalDayKey(nowMs, ports.memoryPolicy.time);
  const todaySources = sources
    .filter((source) => source.dayKey === today && source.kind === 'summary')
    .sort((a, b) => String(a.startAt || '').localeCompare(String(b.startAt || '')));
  const eligible = todaySources.slice(0, Math.max(0, todaySources.length - TODAY_KEEP_RAW_FOLDS));
  if (!eligible.length) return null;
  const segments = ports._todayBriefSegments(today);
  const covered = new Set(segments.flatMap((segment) => segment.sourceIds));
  const pending = eligible.filter((source) => !covered.has(source.id));
  if (!pending.length) return null;
  const estimate = ports.estimateTokens || ((text) => Math.ceil(String(text || '').length / 2));
  const pendingTokens = pending.reduce((sum, source) => sum + estimate(String(source.text || '')), 0);
  if (pendingTokens < TODAY_BRIEF_TRIGGER_TOKENS) return null;
  const startAt = pending[0].startAt || null;
  const endAt = pending.at(-1).endAt || null;
  try {
    const todayMessages = [
      { role: 'system', content: TODAY_SEGMENT_CONTRACT },
      { role: 'user', content: (segments.length
        ? `（今天前面几段已经写过，下面只写新的这一段，不要重复前面的内容）\n${segments.map((segment) => segment.text).join('\n\n')}\n\n`
        : '')
        + `【这一段的折叠摘要】\n${pending.map((source) => `【source=${source.id}】\n${sanitizeDerivedMemoryText(source.text)}`).join('\n\n')}` },
    ];
    const todayMeta = { cardType: 'today-brief', period: { key: today, startAt, endAt }, sourceIds: pending.map((source) => source.id), policy: ports.policy };
    let generated = null;
    if (ports.todayBriefWriter) {
      try {
        generated = await ports._completeGeneratedCard(todayMessages, todayMeta, '今天临时简要版', ports.todayBriefWriter);
      } catch (error) {
        if (error?.code === 'HELPER_QUOTA_WAIT') throw error;
        ports.invokeLog(`[memory] 今天临时简要版专用写手没写成，退回默认写手：${diagnosticError(error)}`);
      }
    }
    if (!generated) generated = await ports._completeGeneratedCard(todayMessages, todayMeta, '今天临时简要版');
    let text = stripGeneratedCardHeading(generated.text);
    // 退回默认写手时不守 1500 字的约，实际写出 4–5.8 千字，每轮都塞进他的上下文。
    // 超过两倍就交给同一个压缩器压一遍；压不动就留原文，不截断。
    if (text.length > TODAY_BRIEF_LIMIT.rewriteAbove) {
      try {
        text = await ports._rewriteOverlongCard({ messages: todayMessages, text, kind: '今天临时简要版',
          generationMeta: todayMeta, generationRoutes: generated.routes || [], limit: TODAY_BRIEF_LIMIT });
      } catch (error) {
        if (error?.code === 'HELPER_QUOTA_WAIT') throw error;
        ports.invokeLog(`[memory] 今天临时简要版压缩没成，留原文：${diagnosticError(error)}`);
      }
    }
    text = normalizeCardUserAddress(text, { sources: pending, memoryPolicy: ports.memoryPolicy }).text;
    assertNoControlPlaneArtifact(text, '今天临时简要版');
    if (!text) throw new Error('今天临时简要版为空');
    const file = ports._todayBriefFile(today);
    const segment = {
      type: 'today-brief-segment', dayKey: today, sourceIds: pending.map((source) => source.id),
      startAt, endAt, sourceTokens: pendingTokens, text,
      routes: generated.routes, createdAt: new Date(ports.invokeNow()).toISOString(),
    };
    const result = { status: 'today-brief', periodKey: today, segment: segments.length + 1 };
    writeSettledCard(file, segment, result, durable => {
      if (durable) return appendFsynced(file, segment, { settlement: durable });
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.appendFileSync(file, `${JSON.stringify(segment)}\n`, { mode: 0o600 });
    });
    ports.invokeLog(`[memory] 今天临时简要版第 ${segments.length + 1} 段：${pending.length} 次折叠、约 ${pendingTokens} token → ${text.length} 字`);
    return result;
  } catch (error) {
    if (error?.code === 'HELPER_QUOTA_WAIT') throw error;
    ports.invokeLog(`[memory] 今天临时简要版没写成，照旧带原文：${diagnosticError(error)}`);
    return null;
  }
}

module.exports = { dependencies, todayBriefFile, todayBriefSegments, settleTodayBrief };

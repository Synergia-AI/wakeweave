// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { appendBoundedJsonl } = require('../../core/durable/compile-manifest-journal.js');
const { stableHash } = require('./semantic-memory-pipeline.js');
const { addDays, operationalDayKey, weekKeyForDay } = require('../../core/history/memory-time.js');
const { unique, latestBy, uniqueSupportedSentences } = require('./semantic-projection-readout.js');

function compileSemanticContext({
  reservedTokens = 0, archiveText = '', archiveBlocks = [], carriedPacketIds = [],
} = {}, { clock, timePolicy, weekCount, showCurrentWeek, projectionsForPeriods,
  readEvidence, estimateTokens, budget, mode, manifestFile, manifestRecords, manifestBytes, log }) {
  const compiledAt = clock();
  const currentDay = operationalDayKey(compiledAt, timePolicy);
  const currentWeek = weekKeyForDay(currentDay);
  const useVerifiedProjections = weekCount > 0
    || showCurrentWeek;
  const neededPeriodKeys = [];
  for (let offset = 1; offset <= weekCount; offset += 1) {
    neededPeriodKeys.push(addDays(currentWeek, -7 * offset));
  }
  if (showCurrentWeek) {
    for (let day = currentWeek; day <= currentDay; day = addDays(day, 1)) {
      neededPeriodKeys.push(day);
    }
  }
  const latest = useVerifiedProjections ? latestBy(
    projectionsForPeriods(neededPeriodKeys).filter((projection) => (
      projection.status === 'accepted'
      && projection.stale !== true
      && ['day', 'week'].includes(projection.projectionType)
    )),
    (projection) => `${projection.projectionType}:${projection.period?.key || ''}`,
  ) : [];
  // 较早周投影默认不进每轮上下文，降低常驻预算。
  //
  // 当前未实现完整卡冲突检测。逐句投影比卡片细得多，整份附带会迅速膨胀上下文。
  // 让他每一轮都背着过去四周的每一句寒暄，不是记得更牢，是脑子里塞满会议记录。
  // 四周周投影合计 99,147 token，占这一层的 94%。
  //
  // ⚠️ 一个字都没删：投影全部留在磁盘与记忆服务里，可搜可查可对质。改的只是
  // 「每轮默认塞给他什么」。
  // 本周的日投影也缺省不带，详见 verifiedCurrentWeekDays。
  // recentWeekCount 设成 0 以外的值可以把周投影放回来（见 semanticRecentWeekCount）。
  const weeks = weekCount <= 0 ? [] : latest
    .filter((projection) => (
      projection.projectionType === 'week'
      && String(projection.period?.key || '') < currentWeek
    ))
    .sort((a, b) => String(b.period?.key || '').localeCompare(String(a.period?.key || '')))
    .slice(0, weekCount);
  const days = !showCurrentWeek ? [] : latest
    .filter((projection) => (
      projection.projectionType === 'day'
      && String(projection.period?.key || '') >= currentWeek
      && String(projection.period?.key || '') <= currentDay
    ))
    .sort((a, b) => String(a.period?.key || '').localeCompare(String(b.period?.key || '')));
  const candidates = [...weeks.reverse(), ...days];
  const carriedPacketIdSet = new Set((carriedPacketIds || []).map(String).filter(Boolean));
  const evidence = candidates.length ? readEvidence() : null;
  const claimPacketById = new Map((evidence?.claims || [])
    .map((claim) => [String(claim.claimId), String(claim.packetId || '')]));
  const eventPacketById = new Map((evidence?.events || [])
    .map((event) => [String(event.eventId), String(event.packetId || '')]));
  const normalizedReservedTokens = Math.max(0, Number(reservedTokens) || 0);
  const normalizedArchiveText = String(archiveText || '').trim();
  const normalizedArchiveBlocks = (Array.isArray(archiveBlocks) ? archiveBlocks : [])
    .filter((block) => block && String(block.text || '').trim())
    .map((block) => ({
      blockId: String(block.id || `archive:${stableHash(block, 24)}`),
      layer: 'archive',
      kind: String(block.kind || 'card'),
      // 月卡也要带上类型，否则记忆服务把它显示成日卡。
      cardType: ['day', 'week', 'month'].includes(block.cardType) ? block.cardType : null,
      periodKey: block.periodKey || null,
      title: block.label || null,
      text: String(block.text || '').trim(),
      tokenEstimate: Math.max(0, Number(block.tokenEstimate) || estimateTokens(block.text)),
    }));
  const archiveTokens = normalizedArchiveText ? estimateTokens(normalizedArchiveText) : 0;
  const selected = [];
  const selectedSentenceKeys = new Set();
  const duplicateOnlyProjectionIds = [];
  const activeOnlyProjectionIds = [];
  let dedupedActiveSentenceCount = 0;
  let usedTokens = 0;
  for (const projection of candidates.reverse()) {
    const supportedSentences = uniqueSupportedSentences(projection, selectedSentenceKeys);
    const uniqueSentences = supportedSentences.filter((item) => {
      if (String(projection?.humanContent || '').trim()) return true;
      const packetIds = unique([
        ...(item.sentence?.supportClaimIds || []).map((id) => claimPacketById.get(String(id))),
        ...(item.sentence?.supportEventIds || []).map((id) => eventPacketById.get(String(id))),
      ]).filter(Boolean);
      const alreadyCarried = packetIds.length > 0
        && packetIds.every((packetId) => carriedPacketIdSet.has(packetId));
      if (alreadyCarried) dedupedActiveSentenceCount += 1;
      return !alreadyCarried;
    });
    if (!uniqueSentences.length) {
      if (supportedSentences.length) activeOnlyProjectionIds.push(projection.projectionId);
      else duplicateOnlyProjectionIds.push(projection.projectionId);
      continue;
    }
    const section = [
      `【${projection.projectionType === 'week' ? '已核验周卡' : '已核验日卡'} ${projection.period?.key || ''}】`,
      uniqueSentences.map((item) => item.text).join('\n'),
    ].join('\n');
    const tokens = estimateTokens(section);
    selected.push({
      projection,
      section,
      tokens,
      sentenceKeys: uniqueSentences.map((item) => item.key),
      sentences: uniqueSentences.map((item) => item.text),
    });
    uniqueSentences.forEach((item) => selectedSentenceKeys.add(item.key));
    usedTokens += tokens;
  }
  selected.reverse();
  const projectionIds = selected.map((item) => item.projection.projectionId);
  const verifiedText = selected.map((item) => item.section).join('\n\n');
  const verifiedPreamble = verifiedText
    ? '【可核验纠错锚点·高优先级】\n'
      + '以下句子有 claim/event 证据支持；如与上方完整卡叙述冲突，'
      + '冲突部分以本层为准，未覆盖的完整卡细节继续保留。'
    : '';
  const combinedText = [
    normalizedArchiveText,
    verifiedText ? `${verifiedPreamble}\n${verifiedText}` : '',
  ].filter(Boolean).join('\n\n');
  const verifiedPreambleTokens = verifiedPreamble
    ? estimateTokens(verifiedPreamble)
    : 0;
  const totalUsedTokens = archiveTokens + verifiedPreambleTokens + usedTokens;
  const totalTokens = normalizedReservedTokens + totalUsedTokens;
  const overBudget = totalTokens > budget;
  const manifest = {
    type: 'semantic-memory-context-manifest',
    schemaVersion: 3,
    compiledAt,
    mode: mode,
    contextLayout: normalizedArchiveBlocks.length
      ? 'full-archive-plus-verified-corrections'
      : 'verified-projections-only',
    currentDay,
    currentWeek,
    selectedArchiveBlockIds: normalizedArchiveBlocks.map((block) => block.blockId),
    selectedProjectionIds: projectionIds,
    duplicateOnlyProjectionIds,
    activeOnlyProjectionIds,
    carriedPacketIds: [...carriedPacketIdSet].sort(),
    dedupedActiveSentenceCount,
    blocks: [
      ...normalizedArchiveBlocks,
      ...selected.map((item) => ({
        blockId: item.projection.projectionId,
        layer: 'verified',
        kind: 'projection',
        cardType: item.projection.projectionType,
        projectionId: item.projection.projectionId,
        projectionType: item.projection.projectionType,
        periodKey: item.projection.period?.key || null,
        title: item.projection.title || null,
        text: item.section,
        sentences: item.sentences,
        tokenEstimate: item.tokens,
      })),
    ],
    archiveBlockCount: normalizedArchiveBlocks.length,
    archiveTokens,
    verifiedBlockCount: selected.length,
    verifiedPreambleTokens,
    uniqueSentenceCount: selectedSentenceKeys.size,
    usedTokens: totalUsedTokens,
    reservedTokens: normalizedReservedTokens,
    totalTokens,
    tokenBudget: budget,
    overBudget,
  };
  // 这份清单只是编译审计账。原来写它失败（轮转锁 3 秒超时、归档冲突）就整个抛出去，
  // 记忆快照跟着写不成、停在上一版，「今天」也停在那一天。现在少记一条账、照常交出编译结果。
  try {
    appendBoundedJsonl(manifestFile, manifest, {
      maxRecords: manifestRecords,
      maxBytes: manifestBytes,
    });
  } catch (error) {
    log(`[semantic-memory] 编译清单这一条没记上（${diagnosticError(error)}），记忆快照照常写`);
  }
  if (overBudget) {
    log(
      `[semantic-memory] 分层上下文超过水位：${totalTokens}/${budget} tokens；`
      + '已完整保留并写入 compile manifest，没有静默裁剪',
    );
  }
  return {
    text: combinedText,
    archiveBlockIds: normalizedArchiveBlocks.map((block) => block.blockId),
    projectionIds,
    duplicateOnlyProjectionIds,
    activeOnlyProjectionIds,
    dedupedActiveSentenceCount,
    uniqueSentenceCount: selectedSentenceKeys.size,
    usedTokens: totalUsedTokens,
    archiveTokens,
    verifiedTokens: verifiedPreambleTokens + usedTokens,
    reservedTokens: normalizedReservedTokens,
    totalTokens,
    budget: budget,
    overBudget,
    manifest,
  };
}

module.exports = { compileSemanticContext };

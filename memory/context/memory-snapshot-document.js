// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { createHash } = require('node:crypto');
const { roundSourceId } = require('../../core/history/memory-sources.js');
const { estimateTokens } = require('../../core/history/conversation-history.js');
const { buildSummaryHistoryCoverage } = require('./memory-summary-coverage.js');

function compileSnapshot({ historyData, tokenBudget, memoryCards, semanticMemory }) {
  const snapshotReservedTokens = Math.max(0, tokenBudget - 60_000);
  // 活跃轮次聊天侧会逐轮原样附上，快照里不该再以 card_pending 原文带一遍；
  // 原来传空数组，换日后、昨天日卡写出来前，凌晨那几轮在提示里出现两遍。和聊天侧同一个算法取 id。
  // 快照写完后这些轮次再被折叠走，折叠是同一次落盘里「删轮次＋追加摘要」，新摘要不在旧快照的覆盖证明里，
  // 聊天侧 uncoveredSummaryHistory 会补进提示，不会一遍都没有。既没 ts 也没 causalIds 的轮次 id 带当时时钟、两边对不上，照旧不扣（宁可重复）。
  const carriedSourceIds = (historyData?.rounds || [])
    .map((round, index) => (round?.ts || round?.causalIds?.length ? roundSourceId(round, index) : null))
    .filter(Boolean);
  const archiveMemory = memoryCards
    ? memoryCards.compile({ historyData, reservedTokens: snapshotReservedTokens, carriedSourceIds, request: {} })
    : null;
  const compiled = semanticMemory?.effectiveCards()
    ? semanticMemory.compile({
        reservedTokens: snapshotReservedTokens,
        archiveText: archiveMemory?.text || '',
        archiveBlocks: archiveMemory?.blocks || [],
        carriedPacketIds: [],
      })
    : archiveMemory;
  const value = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    workerPid: process.pid,
    accounting: {
      mode: 'snapshot-reservation-estimate',
      reservedTokens: snapshotReservedTokens,
      memoryTokens: estimateTokens(String(compiled?.text || '')),
      actualRequestTotalTokens: null,
      archiveDiagnostics: archiveMemory?.manifest?.archiveDiagnostics || null,
      note: 'reservedTokens is a fixed worker reservation, not measured active conversation; request assembly measures actual remaining capacity without clipping',
    },
    text: String(compiled?.text || ''),
    blocks: Array.isArray(compiled?.manifest?.blocks)
      ? compiled.manifest.blocks
      : (Array.isArray(compiled?.blocks) ? compiled.blocks : []),
    // 上面的 blocks 就是 manifest.blocks 那个数组，原来 manifest 里又整份写一遍，
    // 连同 text 正文存了三份（558KB 里约 540KB），离 2MB 上限比看上去近一倍；超了快照就停在旧版。manifest 里不再重复带。
    ...(compiled?.manifest && typeof compiled.manifest === 'object' && !Array.isArray(compiled.manifest)
      ? { manifest: (({ blocks: _sameAsTopLevel, ...rest }) => rest)(compiled.manifest) }
      : {}),
  };
  value.summaryHistoryCoverage = buildSummaryHistoryCoverage(
    historyData.summaryHistory,
    memoryCards,
    archiveMemory,
  );
  value.summaryHistoryCoverageSha256 = createHash('sha256')
    .update(JSON.stringify(value.summaryHistoryCoverage), 'utf8')
    .digest('hex');
  value.contentSha256 = createHash('sha256').update(value.text, 'utf8').digest('hex');
  return value;
}

module.exports = { compileSnapshot };

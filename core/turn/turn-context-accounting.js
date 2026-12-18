// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { createHash } = require('node:crypto');
const { estimateTokens } = require('../text/token-estimate.js');

// 上下文账原来把图片的 base64 当字逐个估，一张 3MB 的图估一次占事件循环约 0.8 秒，
// 还估出几百万 token。data: 开头的长串不再逐字估，每张图按固定数计。只影响这份诊断账，不影响发给模型的内容。
const IMAGE_TOKEN_ESTIMATE = 1000;
function estimateContentTokens(content) {
  let images = 0;
  const json = JSON.stringify(content, (_key, value) => {
    if (typeof value === 'string' && value.length > 256 && value.startsWith('data:')) { images += 1; return 'data:'; }
    return value;
  });
  return estimateTokens(json) + images * IMAGE_TOKEN_ESTIMATE;
}

function describeTurnContext({ causalHash, memoryBlock, compiledMemory, systemContent, renderedRoundTokens,
  userContent, activeTools, persona, bridgeToolRules, dmFormatRule, groupModeRules, recalledBlock, activeRoundCount }) {
  const memoryBlockTokens = estimateTokens(memoryBlock);
  // 从快照读来的记忆只在 manifest 里存这个数，原来每轮诊断都记成 0，整块记忆被算成「包装」。
  const archiveTokens = Number(compiledMemory?.archiveTokens ?? compiledMemory?.manifest?.archiveTokens) || 0;
  const verifiedTokens = Number(compiledMemory?.verifiedTokens) || 0;
  const compiledBlocks = compiledMemory?.blocks || compiledMemory?.manifest?.blocks || [];
  const blockHashes = compiledBlocks.map((block) => createHash('sha256')
    .update(String(block?.text || `${block?.id || block?.blockId || ''}:${block?.tokenEstimate || 0}`))
    .digest('hex'));
  const systemTokens = estimateTokens(systemContent);
  const currentUserTokens = estimateContentTokens(userContent);
  const toolsSchemaTokens = estimateTokens(JSON.stringify(activeTools.map((tool) => tool.definition)));
  return {
    schemaVersion: 1,
    causalHash,
    totalTokensEstimate: systemTokens + renderedRoundTokens + currentUserTokens + toolsSchemaTokens,
    systemTokens,
    personaTokens: estimateTokens(persona),
    runtimeRuleTokens: estimateTokens(bridgeToolRules + dmFormatRule + groupModeRules),
    memoryTokens: memoryBlockTokens,
    archiveTokens,
    verifiedTokens,
    memoryWrapperTokens: Math.max(0, memoryBlockTokens - archiveTokens - verifiedTokens),
    hubRecallTokens: estimateTokens(recalledBlock),
    activeRoundTokens: renderedRoundTokens,
    currentUserTokens,
    toolsSchemaTokens,
    activeRoundCount,
    archiveBlockCount: Number(compiledMemory?.manifest?.archiveBlockCount) || 0,
    verifiedBlockCount: Number(compiledMemory?.manifest?.verifiedBlockCount) || 0,
    dedupedCardCount: 0,
    retainedOverlapCardCount: 0,
    dedupedActiveSentenceCount: Number(compiledMemory?.dedupedActiveSentenceCount) || 0,
    activeOnlyProjectionCount: compiledMemory?.activeOnlyProjectionIds?.length || 0,
    duplicateBlockHashCount: blockHashes.length - new Set(blockHashes).size,
  };
}

module.exports = { describeTurnContext };

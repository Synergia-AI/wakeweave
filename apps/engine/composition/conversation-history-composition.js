// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { proofreadFoldSummary, correctFoldSummary } = require('../../../memory/fold/fold-summary-review.js');
const { ConversationHistory } = require('./history-with-fold.js');
const { sanitizeDerivedMemoryText } = require('../../../memory/context/control-plane-boundary.js');
const { renderLegacyGroupUserForContext, sanitizeLegacyGroupSummary } = require('../../../channels/telegram/group/group-prompt.js');
const { buildProductionFoldMessages } = require('../../../memory/fold/production-fold-messages.js');

function createConversationHistory(opts, {
  foldTimeoutMs, foldModel, apiKey, backendUrl, fold, ownerAlert, followups, semanticMode,
  semanticMemory, verifyBeforeFold, proofread, correct, memoryPolicy, memoryFoldLogDir,
  semanticEntities, renderAssistant, runtimeRole, log,
}) {
  return new ConversationHistory({
    historyFile: opts.historyFile,
    tokenBudget: Number(opts.historyTokenBudget) || 10000,
    roundsBudget: Number(opts.roundsBudget) || 30,
    hardTokenCap: Number(opts.historyHardTokenCap) || 150000,
    activeSoftTokenWatermark: opts.historyActiveSoftTokens,
    activeTargetTokenWatermark: opts.historyActiveTargetTokens,
    roundHardLimit: Number(opts.historyRoundHardLimit) || 120,
    minimumRawTailRounds: Number(opts.historyMinimumRawTailRounds) || 8,
    summaryHistoryLimit: Number(opts.summaryHistoryLimit) || 64,
    foldSummaryMaxChars: Number(opts.foldSummaryMaxChars) || 6000,
    foldTimeoutMs: foldTimeoutMs,
    foldModel: foldModel,
    apiKey: apiKey,
    backendUrl: backendUrl,
    foldRequest: async (messages) => {
      const json = await fold(messages);
      return followups() ? followups().consumeFoldResponse(json) : json;
    },
    semanticMemoryMode: semanticMode,
    semanticFold: semanticMemory()
      ? (rounds) => semanticMemory().foldRounds(rounds)
      : null,
    // 折叠前一次验完这批要折的轮次。ensurePackets 是显式指名调用，
    // 天然直通 on-demand 闸门 —— 平时不预验、折叠前验，两者不冲突。
    semanticVerifyBatch: semanticMemory() && verifyBeforeFold
      ? (packetIds, options) => semanticMemory().ensurePackets(packetIds, options)
      : null,
    foldAlert: ownerAlert,
    // 折叠后就地校对：原文 + 摘要 → 一次请求。
    foldProofread: (payload) => proofread(payload),
    // 补验通过后，拿这批的已核验事实回头校对那条摘要。
    semanticVerifiedText: semanticMemory()
      ? (packetIds) => semanticMemory().verifiedTextForPackets(packetIds)
      : null,
    foldCorrection: semanticMemory()
      ? (payload) => correct(payload)
      : null,
    foldVerifyRetryLimit: Number(opts.foldVerifyRetryLimit) || 5,
    foldVerifyCooldownMs: Number(opts.foldVerifyCooldownMs) || 30 * 60 * 1000,
    memoryPolicy,
    foldLogDir: memoryFoldLogDir,
    renderOwnerForContext: renderLegacyGroupUserForContext,
    renderAssistant: renderAssistant,
    sanitizeSummary: (text) => sanitizeDerivedMemoryText(sanitizeLegacyGroupSummary(text)),
    foldEntityDisplayNames: semanticEntities.map((entity) => entity.canonicalDisplayName),
    foldOwnerLabel: memoryPolicy.owner.displayName,
    foldAssistantLabel: memoryPolicy.agent.displayName,
    buildFoldMessages: opts.buildFoldMessages || (followups()
      ? (payload) => buildProductionFoldMessages({ ...payload, followupOpen: followups().renderOpen(),
        followupStanding: followups().renderStanding() })
      : buildProductionFoldMessages),
    onFolded: typeof opts.onFolded === 'function' ? opts.onFolded : null,
    foldExecutionMode: runtimeRole === 'worker' ? 'worker' : 'external',
    onFoldRequested: typeof opts.onFoldRequested === 'function' ? opts.onFoldRequested : null,
    log: log,
  });
}

function runMemoryFoldOnce(client, foldCommitId) {
  return client.history.runWorkerFoldOnce(foldCommitId);
}

function hasMemoryFoldCommit(client, foldCommitId) {
  return client.history.hasFoldCommit(foldCommitId);
}

function recoverMemoryFoldRounds(client, foldCommitId) {
  return client.history.recoverFoldRounds(foldCommitId);
}

// 折叠后校对摘要：拿**这一段的原文**当唯一权威，一次请求。
//
// 与下面那个 _correctFoldSummary 的区别：那个拿「已核验断言」当参照，要先跑完
// 结构化核验流水线（实测每片段 8.1 次请求，一次折叠两百多次）；这个直接拿原文
// 对摘要，一次就够。主人要的一直是后者。
function proofreadFoldSummaryWithClient(client, payload) {
  return proofreadFoldSummary(payload, {
    fold: (messages, options) => client._callFoldApi(messages, options), log: message => client.log(message),
  });
}

// 拿已核验事实校对一条折叠摘要（用户机制第 5 步）。
// 只改矛盾处；没有矛盾就回 NO_CHANGE。走折叠链（便宜那条），
// 且只在补验成功之后才会被调到，属于低频操作。
function correctFoldSummaryWithClient(client, payload) {
  return correctFoldSummary(payload, {
    fold: (messages, options) => client._callFoldApi(messages, options), log: message => client.log(message),
  });
}

module.exports = {
  createConversationHistory,
  runMemoryFoldOnce, hasMemoryFoldCommit, recoverMemoryFoldRounds,
  proofreadFoldSummaryWithClient, correctFoldSummaryWithClient,
};

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
const verifiedPages = require('../../../memory/context/verified-memory-pages.js');

const fs = require('node:fs');
const path = require('node:path');
const { createSemanticMemoryModelAdapter, EXTRACTOR_PROMPT_VERSION } = require('../../../memory/semantic/semantic-memory-model-adapter.js');
const { inspectFullReadiness, SemanticMemoryManager } = require('../../../memory/semantic/semantic-memory-manager.js');
const { applyPacketReviews, readLatestJsonl } = require('../../../memory/semantic/semantic-memory-store.js');
const { estimateTokens } = require('../../../core/history/conversation-history.js');

function inspectSemanticFullCutover({
  historyFile,
  semanticMemoryDir,
} = {}) {
  if (!historyFile) throw new Error('full readiness 缺少 historyFile');
  if (!semanticMemoryDir) throw new Error('full readiness 缺少 semanticMemoryDir');
  let history = { rounds: [] };
  if (fs.existsSync(historyFile)) {
    try {
      history = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
    } catch (error) {
      const wrapped = new Error(`full readiness 无法读取 active history：${diagnosticError(error)}`);
      wrapped.code = 'SEMANTIC_FULL_PREFLIGHT_READ_FAILED';
      throw wrapped;
    }
  }
  if (!history || typeof history !== 'object' || !Array.isArray(history.rounds)) {
    const error = new Error('full readiness 发现 active history 结构无效');
    error.code = 'SEMANTIC_FULL_PREFLIGHT_READ_FAILED';
    throw error;
  }
  return inspectFullReadiness({
    rounds: history.rounds,
    packets: applyPacketReviews(
      readLatestJsonl(path.join(semanticMemoryDir, 'packets.jsonl'), 'packetId'),
      readLatestJsonl(path.join(semanticMemoryDir, 'packet-reviews.jsonl'), 'reviewId'),
    ),
    queueRecords: readLatestJsonl(path.join(semanticMemoryDir, 'inbox.jsonl'), 'packetId'),
  });
}

function createSemanticRuntime(opts, { mode, semanticMemoryDir, semanticEntities, memoryPolicy, extractorModel, fold, verify, log }) {
  if (mode === 'full') {
    const readiness = inspectSemanticFullCutover({
      historyFile: opts.historyFile,
      semanticMemoryDir,
    });
    if (!readiness.ready) {
      const error = new Error(
        'semanticMemoryMode=full 启动门未通过：'
        + `active=${readiness.activeRoundCount}，`
        + `unbound=${readiness.unboundRoundIndexes.length}，`
        + `duplicate=${readiness.duplicatePacketIds.length}，`
        + `uncommitted=${readiness.uncommittedPacketIds.length}。`
        + '请保持 cards，等待旧轮次自然折叠排空并完成 semantic maintenance。',
      );
      error.code = 'SEMANTIC_FULL_NOT_READY';
      error.readiness = readiness;
      throw error;
    }
  }

  if (mode === 'off') return null;
  const semanticAdapter = createSemanticMemoryModelAdapter({
    memoryPolicy,
    // 原来写死 maxTokens 12000，实测 reasoning 就吃掉 11,950，
    // 抽取结果被 finish_reason=length 截断 → cursor 不推进 → 同一批反复重来
    // 且越滚越大。去掉上限，跟折叠一样让模型写完自己停。
    completeExtractor: (messages, { repair = false } = {}) => fold(messages, {
      usagePurpose: repair ? 'semantic-extract-repair' : 'semantic-extract',
    }),
    // 核验请求曾是记账盲区（成功既不进 usage 日志也不写 engine
    // 日志），站子账单上的批量小请求因此被误判为外部泄露。_providerMeta 记
    // 实际命中的渠道与模型，semanticVerifierModel 未配置时落主模型。
    completeVerifier: verify,
    // 高风险二审走与主核验不同的路由和对抗式 prompt；当独立折叠端点不可用时，
    // _callFoldApi 才 failover 到 provider 的 fold model，仍不会复用主核验上下文。
    completeHighRisk: (messages, { purpose = 'semantic-high-risk-single' } = {}) => (
      fold(messages, { usagePurpose: purpose })
    ),
  });
  return new SemanticMemoryManager({
    directory: semanticMemoryDir,
    mode: mode,
    memoryPolicy,
    entities: semanticEntities,
    extract: semanticAdapter.extract,
    verify: semanticAdapter.verify,
    verifyBatch: semanticAdapter.verifyBatch,
    verifyHighRisk: semanticAdapter.verifyHighRisk,
    verifyHighRiskBatch: semanticAdapter.verifyHighRiskBatch,
    verifierMode: opts.semanticVerifierMode || 'serial',
    batchMaxClaims: Number(opts.semanticBatchMaxClaims) || 4,
    batchMaxVerdictFields: Number(opts.semanticBatchMaxVerdictFields) || 20,
    // 高风险二审继续逐条独立核验；主审只有在命题合同判定为正向、asserted、
    // 无歧义限定/反驳窗口时才可进批。最终放行仍要求独立二审同时支持。
    batchHighRisk: opts.semanticBatchHighRisk === true,
    extractorModel: extractorModel,
    extractorPromptVersion: EXTRACTOR_PROMPT_VERSION,
    recentWeekCount: Number(opts.memoryRecentWeekCount) || 4,
    // 可核验层带几周周投影，缺省 0（不带）。与上面那个 recentWeekCount
    // （完整卡层带几周周卡）是两件事，别混。见 semantic-memory-manager 长注释。
    verifiedRecentWeekCount: Number(opts.semanticVerifiedRecentWeekCount) || 0,
    // 本周日投影缺省不传入核验，显式开启才纳入输入。
    verifiedCurrentWeekDays: opts.semanticVerifiedCurrentWeekDays === true,
    verifyPolicy: opts.semanticVerifyPolicy === 'on-demand' ? 'on-demand' : 'eager',
    contextTokenBudget: Number(opts.memoryContextTokenBudget) || 180_000,
    estimateTokens,
    log,
  });
}

function maintainSemanticPackets(client, packetIds) {
  if (!client.semanticMemory) return { status: 'disabled', pendingCount: 0 };
  if (client.semanticFoldVerify === false) return { status: 'disabled', pendingCount: 0 };
  return client.semanticMemory.maintainPacketsStep(packetIds);
}

function maintainSemanticMemory(client) {
  if (!client.semanticMemory) return { status: 'disabled' };
  return client.semanticMemory.maintainOne();
}

function verifiedLookupIdentity(args) {
  return verifiedPages.pageIdentity(args);
}

function verifiedLookupSourceVersion(client) {
  return verifiedPages.sourceVersion(client.semanticMemory);
}

function lookupVerifiedMemory(client, args) {
  return verifiedPages.lookupPage({
    semantic: client.semanticMemory, role: client.memoryRuntimeRole,
    verifyOnFold: client.semanticFoldVerify, resultDir: client.memoryLookupResultDir,
    enqueue: client.enqueueMemoryJob && (job => client.enqueueMemoryJob(job)),
  }, args);
}

function processVerifiedLookup(client, args) {
  return verifiedPages.processPage({
    semantic: client.semanticMemory, role: client.memoryRuntimeRole,
    verifyOnFold: client.semanticFoldVerify, resultDir: client.memoryLookupResultDir,
    refreshSnapshot: () => client.writeMemoryContextSnapshot(),
  }, args);
}

function queueSemanticPartialReview(client, packetId) {
  if (!client.semanticMemory) return { status: 'disabled', packetId: null };
  return client.semanticMemory.queuePartialReview(packetId);
}

module.exports = {
  inspectSemanticFullCutover, createSemanticRuntime,
  maintainSemanticPackets, maintainSemanticMemory, verifiedLookupIdentity,
  verifiedLookupSourceVersion, lookupVerifiedMemory, processVerifiedLookup,
  queueSemanticPartialReview,
};

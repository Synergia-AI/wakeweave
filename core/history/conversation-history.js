// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { requireDeploySection } = require('../contracts/deploy-profile.js');
const path = require('node:path');
const { normalizeMemoryPolicy } = require('../config/memory-policy.js');
const {
  fsyncDirectoryFor,
  readFirstCompleteJsonlRecord,
  sha256FilePrefix,
  transcriptAnchor,
  causalCheckpointDigest,
  writeJsonAtomic,
} = require('./history-transcript-io.js');
const { estimateTokens } = require('./history-round-projection.js');
const { assertFoldPort } = require('../contracts/fold-port.js');
const {
  createCausalIndex,
  createRawTranscript,
  createActiveHistoryStore,
  createHistoryTurns,
  createHistoryArchive,
  createHistoryFoldCycle,
  createFoldReview,
  createFoldSummary,
} = require('./history-components.js');

const DEFAULT_BACKEND_URL = requireDeploySection('endpoints').historyBackend;

function defaultRenderAssistantForContext(value) {
  return String(value || '');
}

function textIdentity(value) {
  return String(value || '');
}

class ConversationHistory {
  constructor({
    historyFile,
    transcriptFile = `${historyFile}.transcript.jsonl`,
    transcriptAssetDir = `${historyFile}.transcript-assets`,
    transcriptCheckpointFile = path.join(transcriptAssetDir, 'causal-index-v1.json'),
    tokenBudget = 10000,
    // Legacy installations can still use round-count folding. Production
    // runtimes should prefer the token soft/target watermarks below.
    // hardTokenCap 是异常保底：内容异常暴涨时轮数没到也提前触发，防止上下文
    // 冲出模型窗口。默认 150000——活跃区正常上限是 60 轮长对话（约 9-12 万
    // token，gemini pro 级主模型无压力），硬顶必须高于常态水位才配叫异常保底
    // （第一版设 50000，60 轮常态就超，等于把"30 轮一折"架空）。
    // summaryHistoryLimit 是摘要滑动窗口大小——只保留最近 N 次独立折叠摘要
    // 喂给模型，更早的摘要归档到磁盘但不再占用上下文。
    // Summary history is a bounded active view, not the authority. Older
    // summaries are archived append-only and remain available to recall.
    roundsBudget = 30,
    hardTokenCap = 150000,
    activeSoftTokenWatermark = null,
    activeTargetTokenWatermark = null,
    roundHardLimit = 120,
    minimumRawTailRounds = 8,
    summaryHistoryLimit = 64,
    foldSummaryMaxChars = 1500,
    foldModel,
    foldTimeoutMs,
    apiKey,
    backendUrl,
    foldRequest = null,
    semanticMemoryMode = 'off',
    semanticFold = null,
    semanticVerifyBatch = null,
    foldAlert = null,
    foldVerifyRetryLimit = 5,
    foldVerifyCooldownMs = 30 * 60 * 1000,
    foldVerifyBudgetMs = 5 * 60 * 1000,
    foldVerifyMaxRounds = 3,
    foldVerifyAbandonAfterMs = 6 * 60 * 60 * 1000,
    semanticVerifiedText = null,
    foldCorrection = null,
    foldProofread = null,
    memoryPolicy = {},
    foldLogDir = null,
    onFolded = null,
    foldExecutionMode = 'inline',
    onFoldRequested = null,
    stateLockDir = `${historyFile}.lock`,
    renderOwnerForContext = textIdentity,
    renderAssistant = defaultRenderAssistantForContext,
    sanitizeSummary = textIdentity,
    foldEntityDisplayNames = [],
    foldOwnerLabel = null,
    foldAssistantLabel = null,
    buildFoldMessages = null,
    fetchImpl = globalThis.fetch,
    log = console.log,
  }, foldPort) {
    this._foldPort = assertFoldPort(foldPort);
    this.historyFile = historyFile;
    this.transcriptFile = transcriptFile;
    this.transcriptAssetDir = transcriptAssetDir;
    this.transcriptCheckpointFile = transcriptCheckpointFile;
    this.tokenBudget = tokenBudget;
    this.roundsBudget = Math.max(1, Number(roundsBudget) || 30);
    this.hardTokenCap = Math.max(this.tokenBudget, Number(hardTokenCap) || 150000);
    const softWatermark = Number(activeSoftTokenWatermark);
    this.tokenDrivenFold = Number.isFinite(softWatermark) && softWatermark > 0;
    this.activeSoftTokenWatermark = this.tokenDrivenFold ? softWatermark : null;
    this.activeTargetTokenWatermark = this.tokenDrivenFold
      ? Math.min(
          softWatermark,
          Math.max(1, Number(activeTargetTokenWatermark) || Math.floor(softWatermark * 0.67)),
        )
      : null;
    this.roundHardLimit = Math.max(2, Number(roundHardLimit) || 120);
    this.minimumRawTailRounds = Math.max(1, Number(minimumRawTailRounds) || 8);
    // 日界线接管摘要去留；这里只剩显著偏大的异常保护上限。
    this.summaryHistoryLimit = Math.max(1, Number(summaryHistoryLimit) || 64);
    this.foldSummaryMaxChars = Math.max(200, Number(foldSummaryMaxChars) || 1500);
    this.foldModel = foldModel;
    // 只用于没注入 foldRequest 的直连回退；生产的折叠超时在 openrouter-client
    // 的 backgroundTimeoutMs（默认 10 分钟）。
    this.foldTimeoutMs = Math.max(1000, Number(foldTimeoutMs) || 600000);
    this.apiKey = apiKey;
    this.backendUrl = backendUrl || DEFAULT_BACKEND_URL;
    this.foldRequest = typeof foldRequest === 'function' ? foldRequest : null;
    this.semanticMemoryMode = String(semanticMemoryMode || 'off');
    this.semanticFold = typeof semanticFold === 'function' ? semanticFold : null;
    // 折叠前把当前段集中核验一次，避免逐条消息反复核验。失败重试五次，仍失败时告警并照常折叠。
    // 冷却三十分钟后进入补验。full 模式等待校验通过，如果所有渠道都不可用会阻塞折叠。
    this.semanticVerifyBatch = typeof semanticVerifyBatch === 'function' ? semanticVerifyBatch : null;
    this.foldAlert = typeof foldAlert === 'function' ? foldAlert : null;
    this.foldVerifyRetryLimit = Math.max(1, Number(foldVerifyRetryLimit) || 5);
    this.foldVerifyCooldownMs = Math.max(60_000, Number(foldVerifyCooldownMs) || 30 * 60 * 1000);
    // 折叠前那一趟核验的总时间预算。超了就按未验处理（报警 + 照常折叠 + 冷却补验），
    // 否则积压一大，折叠会被核验拖住好几个小时，活跃上下文一路涨向硬上限。
    this.foldVerifyBudgetMs = Math.max(30_000, Number(foldVerifyBudgetMs) || 5 * 60 * 1000);
    // 积压时，多条超出核验预算的摘要会在同一冷却周期反复耗尽预算，补验始终追不上。
    // 因此给补验设置重试轮数及摘要时限，先达到任一项即放弃自动重试，只向用户告警一次。
    // 原文和已有核验结果保留，供手工补验。
    this.foldVerifyMaxRounds = Math.max(1, Number(foldVerifyMaxRounds) || 3);
    this.foldVerifyAbandonAfterMs = Math.max(
      10 * 60_000,
      Number(foldVerifyAbandonAfterMs) || 6 * 60 * 60 * 1000,
    );
    // 补验通过后，拿已核验事实回头校对摘要。只修正有明确矛盾的内容，原文留底，任何环节失败都放弃这次修正。
    this.semanticVerifiedText = typeof semanticVerifiedText === 'function' ? semanticVerifiedText : null;
    this.foldCorrection = typeof foldCorrection === 'function' ? foldCorrection : null;
    this.foldProofread = typeof foldProofread === 'function' ? foldProofread : null;
    this.memoryPolicy = normalizeMemoryPolicy(memoryPolicy);
    this.foldLogDir = foldLogDir ? path.resolve(foldLogDir) : null;
    // 折叠真正落盘后触发记忆维护，避免每轮对话都重新整理记忆。
    this.onFolded = typeof onFolded === 'function' ? onFolded : null;
    this.foldExecutionMode = ['inline', 'external', 'worker'].includes(foldExecutionMode)
      ? foldExecutionMode
      : 'inline';
    this.onFoldRequested = typeof onFoldRequested === 'function' ? onFoldRequested : null;
    this.stateLockDir = path.resolve(stateLockDir);
    this.renderOwnerForContext = typeof renderOwnerForContext === 'function'
      ? renderOwnerForContext
      : textIdentity;
    this.renderAssistantForContext = typeof renderAssistant === 'function'
      ? renderAssistant
      : defaultRenderAssistantForContext;
    this.sanitizeSummary = typeof sanitizeSummary === 'function'
      ? sanitizeSummary
      : textIdentity;
    this.foldEntityDisplayNames = [...new Set([
      this.memoryPolicy.owner.displayName,
      this.memoryPolicy.agent.displayName,
      ...(Array.isArray(foldEntityDisplayNames) ? foldEntityDisplayNames : []),
    ].map(String).filter(Boolean))];
    this.foldOwnerLabel = String(
      foldOwnerLabel || this.memoryPolicy.sourceLabels.input,
    );
    this.foldAssistantLabel = String(
      foldAssistantLabel || this.memoryPolicy.sourceLabels.assistant,
    );
    this.buildFoldMessages = typeof buildFoldMessages === 'function' ? buildFoldMessages : null;
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
    this.log = log;
    this._closing = false;
    this._ensureTranscriptBootstrap();
  }

  get foldPort() { return this._foldPort; }
  get causalIndex() { return this._causalIndex ??= createCausalIndex(this); }
  get rawTranscript() { return this._rawTranscript ??= createRawTranscript(this); }
  get activeHistoryStore() { return this._activeHistoryStore ??= createActiveHistoryStore(this); }
  get historyTurns() { return this._historyTurns ??= createHistoryTurns(this); }
  get historyArchive() { return this._historyArchive ??= createHistoryArchive(this, this.foldPort); }
  get historyFoldCycle() { return this._historyFoldCycle ??= createHistoryFoldCycle(this, this.foldPort); }
  get foldReview() { return this._foldReview ??= createFoldReview(this, this.foldPort); }
  get foldSummary() { return this._foldSummary ??= createFoldSummary(this, this.foldPort); }
  get _backgroundFold() { return this.historyFoldCycle.pendingTask; }
  get _foldRequested() { return this.historyFoldCycle.requested; }
  get _stateChain() { return this.activeHistoryStore.pendingState; }
  get _writeChain() { return this.activeHistoryStore.pendingWrite; }

  close() {
    this._closing = true;
    this._writeCausalCheckpoint({ force: true });
  }

  async waitForBackgroundFolds() {
    // A completed worker may hand off another requested pass in its finally
    // turn. Loop until both the worker and the state/write chains are quiet.
    while (this._backgroundFold) await this._backgroundFold;
    await this._stateChain.catch(() => {});
    await this._writeChain.catch(() => {});
  }

  _causalKey(...args) { return this.causalIndex._causalKey(...args); }
  _resetCausalCacheState(...args) { return this.causalIndex._resetCausalCacheState(...args); }
  _readCausalCheckpoint(...args) { return this.causalIndex._readCausalCheckpoint(...args); }
  _hydrateCausalCheckpoint(...args) { return this.causalIndex._hydrateCausalCheckpoint(...args); }
  _writeCausalCheckpoint(...args) { return this.causalIndex._writeCausalCheckpoint(...args); }
  _applyTranscriptIndexEntry(...args) { return this.causalIndex._applyTranscriptIndexEntry(...args); }
  _scanTranscriptFrom(...args) { return this.causalIndex._scanTranscriptFrom(...args); }
  _ensureCausalCache(...args) { return this.causalIndex._ensureCausalCache(...args); }
  _resolveCausalLocator(...args) { return this.causalIndex._resolveCausalLocator(...args); }
  _resolveCausalId(...args) { return this.causalIndex._resolveCausalId(...args); }
  knownMemorySourceIds(...args) { return this.causalIndex.knownMemorySourceIds(...args); }
  findTurnByCausalIds(...args) { return this.causalIndex.findTurnByCausalIds(...args); }
  causalCoverage(...args) { return this.causalIndex.causalCoverage(...args); }
  isCausalCommitted(...args) { return this.causalIndex.isCausalCommitted(...args); }
  _ensureTranscriptBootstrap(...args) { return this.rawTranscript._ensureTranscriptBootstrap(...args); }
  _appendTranscript(...args) { return this.rawTranscript._appendTranscript(...args); }
  _ensureTranscriptProofState(...args) { return this.rawTranscript._ensureTranscriptProofState(...args); }
  transcriptProof(...args) { return this.rawTranscript.transcriptProof(...args); }
  verifyTranscriptProof(...args) { return this.rawTranscript.verifyTranscriptProof(...args); }
  hasDurableAuthority(...args) { return this.rawTranscript.hasDurableAuthority(...args); }
  _commitCausal(...args) { return this.rawTranscript._commitCausal(...args); }
  _mutateState(...args) { return this.activeHistoryStore._mutateState(...args); }
  _acquireStateLock(...args) { return this.activeHistoryStore._acquireStateLock(...args); }
  _reclaimStaleStateLock(...args) { return this.activeHistoryStore._reclaimStaleStateLock(...args); }
  _normalizeLoaded(...args) { return this.activeHistoryStore._normalizeLoaded(...args); }
  _load(...args) { return this.activeHistoryStore._load(...args); }
  _saveSync(...args) { return this.activeHistoryStore._saveSync(...args); }
  _save(...args) { return this.activeHistoryStore._save(...args); }
  getData(...args) { return this.activeHistoryStore.getData(...args); }
  restoreUncommittedTurn(...args) { return this.historyTurns.restoreUncommittedTurn(...args); }
  rewindLastTurn(...args) { return this.historyTurns.rewindLastTurn(...args); }
  replace(...args) { return this.historyTurns.replace(...args); }
  reset(...args) { return this.historyTurns.reset(...args); }
  appendTurn(...args) { return this.historyTurns.appendTurn(...args); }
  correctTurn(...args) { return this.historyTurns.correctTurn(...args); }
  appendSummary(...args) { return this.historyArchive.appendSummary(...args); }
  _appendSummaryToData(...args) { return this.historyArchive._appendSummaryToData(...args); }
  _archiveSummary(...args) { return this.historyArchive._archiveSummary(...args); }
  _archiveSourceParts(...args) { return this.historyArchive._archiveSourceParts(...args); }
  _appendFoldDiary(...args) { return this.historyArchive._appendFoldDiary(...args); }
  _archiveOverflow(...args) { return this.historyArchive._archiveOverflow(...args); }
  _activeTokenCount(...args) { return this.historyFoldCycle._activeTokenCount(...args); }
  _foldPlan(...args) { return this.historyFoldCycle._foldPlan(...args); }
  _roundIdentity(...args) { return this.historyFoldCycle._roundIdentity(...args); }
  _prefixMatches(...args) { return this.historyFoldCycle._prefixMatches(...args); }
  _requestBackgroundFold(...args) { return this.historyFoldCycle._requestBackgroundFold(...args); }
  _runBackgroundFold(...args) { return this.historyFoldCycle._runBackgroundFold(...args); }
  runWorkerFoldOnce(...args) { return this.historyFoldCycle.runWorkerFoldOnce(...args); }
  getFoldCommit(...args) { return this.historyFoldCycle.getFoldCommit(...args); }
  hasFoldCommit(...args) { return this.historyFoldCycle.hasFoldCommit(...args); }
  recoverFoldRounds(...args) { return this.historyFoldCycle.recoverFoldRounds(...args); }
  _verifyBeforeFold(...args) { return this.foldReview._verifyBeforeFold(...args); }
  _runVerifyAttempts(...args) { return this.foldReview._runVerifyAttempts(...args); }
  _scheduleFoldVerifyRetry(...args) { return this.foldReview._scheduleFoldVerifyRetry(...args); }
  _correctSummaryFromVerification(...args) { return this.foldReview._correctSummaryFromVerification(...args); }
  pendingFoldVerifications(...args) { return this.foldReview.pendingFoldVerifications(...args); }
  restorePendingFoldVerifications(...args) { return this.foldReview.restorePendingFoldVerifications(...args); }
  retryPendingFoldVerifications(...args) { return this.foldReview.retryPendingFoldVerifications(...args); }
  _emitAbandonAlert(...args) { return this.foldReview._emitAbandonAlert(...args); }
  _updateSummaryVerification(...args) { return this.foldReview._updateSummaryVerification(...args); }
  _emitFoldVerifyAlert(...args) { return this.foldReview._emitFoldVerifyAlert(...args); }
  _localTimeLabel(...args) { return this.foldSummary._localTimeLabel(...args); }
  _foldRangeLabel(...args) { return this.foldSummary._foldRangeLabel(...args); }
  _summaryMetadata(...args) { return this.foldSummary._summaryMetadata(...args); }
  _renderFoldSourceText(...args) { return this.foldSummary._renderFoldSourceText(...args); }
  _proofreadFoldSummary(...args) { return this.foldSummary._proofreadFoldSummary(...args); }
  _emitProofreadAlert(...args) { return this.foldSummary._emitProofreadAlert(...args); }
  _generateFoldSummary(...args) { return this.foldSummary._generateFoldSummary(...args); }
  _recentSummaryContext(...args) { return this.foldSummary._recentSummaryContext(...args); }
}

module.exports = {
  ConversationHistory,
  causalCheckpointDigest,
  estimateTokens,
  fsyncDirectoryFor,
  readFirstCompleteJsonlRecord,
  transcriptAnchor,
  writeJsonAtomic,
  sha256FilePrefix,
};

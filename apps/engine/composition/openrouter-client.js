// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 角色 bridge client facade. Runtime construction and feature behavior live in their owning modules.
const { accountingProvider, accountProviderRequests, appendProviderRequest } = require('../../../providers/routing/provider-request-accounting.js');
const { recordUsage, recordTimeline } = require('../../../providers/routing/provider-usage-log.js');
const { requestSemanticVerification } = require('../../../memory/semantic/semantic-provider-verification.js');
const bridgeMemory = require('./bridge-memory-composition.js');
const foldHistory = require('./conversation-history-composition.js');
const { buildReadFileTool } = require('../../../tools/read-file-tool.js');
const { buildWriteDiaryTool } = require('../../../tools/write-diary-tool.js');
const { stripProviderWrapperCandidate } = require('../../../safety/provider-candidate-normalization.js');
const { stabilizeTurnCompletion } = require('../../../core/turn/turn-completion.js');
const { repairTurnResponseContract } = require('../../../core/turn/turn-response-contract.js');
const {
  resetSession, writeSessionSummary, rewindSession, recoverCommittedSessionResponse,
} = require('../../../core/session/conversation-session.js');
const { isSafetyBlockedFinishReason } = require('../../../safety/candidate-output.js');
const { assertFoldNotSafetyBlocked } = require('../../../memory/fold/fold-output-contract.js');
const { requestReplacement, reviewProviderCandidate } = require('../../../safety/provider-output-review.js');
const {
  ConversationHistory,
  estimateTokens,
} = require('./history-with-fold.js');
const { describeCardRequestShape } = require('../../../providers/helpers/card-provider-trace.js');
const semanticRuntime = require('./semantic-runtime-composition.js');
const { inspectSemanticFullCutover } = semanticRuntime;
const { buildSemanticTurnPacket, resolveSemanticUserEntity } = require('../../../memory/semantic/semantic-turn-packet.js');

const { AsyncPermitPool } = require('../../../providers/helpers/fold-permit-pool.js');
const { parseSseProviderPayload } = require('../../../providers/openai-compatible/provider-response-reader.js');
const { backgroundDispatcher, backgroundFetchInit } = require('../../../providers/helpers/provider-background-transport.js');
const { describeProviderError, isTimeoutProviderError } = require('../../../providers/openai-compatible/provider-error-classification.js');
const { runOpenRouterToolLoop, executeRegisteredTool } = require('./openrouter-tool-loop-adapter.js');
const { outputGuard } = require('./turn-ports-composition.js');
const {
  askThroughForeground, loadForegroundPersona, formatForegroundParts, recordForegroundOwnerStatus,
} = require('./openrouter-foreground-adapter.js');
const {
  initializeOpenRouterClient, groupRouteHealthFor, foldRouteHealthFor, chatTransportFor, createOpenRouterAgy,
} = require('./openrouter-runtime-assembly.js');
const { listProviderModels, probeProviderModel } = require('../../../providers/routing/provider-model-health.js');
const {
  describeConfiguredModels, resolveFoldCandidate,
} = require('../../../providers/routing/provider-route-selection.js');
const { createIdleTimeout } = require('../../../providers/openai-compatible/provider-request-timing.js');
const { withModelOutbound } = require('../../../core/transport/model-outbound.js');
const { foldInputChars, withFoldEndpointPermit } = require('../../../providers/helpers/fold-endpoint-permit.js');
const { requestConfiguredEndpoint, requestConfiguredProvider, dispatchConfiguredChain, dispatchFold } = require('../../../providers/helpers/fold-dispatch-adapter.js');
const { statusOwnerMessages } = require('../../../memory/context/owner-status-evidence.js');
const { buildRecallEventTool } = require('../../../memory/recall/semantic-recall-tools.js');
const { buildSearchMemoryTool } = require('../../../tools/memory-search-tool.js');

const { activeProviderStateFor } = require('../../../providers/routing/active-provider-state.js');

class OpenRouterClient {
  get activeProviderIndex() {
    return activeProviderStateFor(this).index;
  }

  set activeProviderIndex(index) {
    activeProviderStateFor(this).index = index;
  }

  get activeProviderStickyUntil() {
    return activeProviderStateFor(this).stickyUntil;
  }

  set activeProviderStickyUntil(until) {
    activeProviderStateFor(this).stickyUntil = until;
  }

  get foldRouteHealth() {
    return foldRouteHealthFor(this);
  }

  get groupRouteHealth() {
    return groupRouteHealthFor(this);
  }

  constructor(opts = {}) {
    this.modelOutbound = opts.modelOutbound;
    initializeOpenRouterClient(this, opts);
  }

  isTripped() {
    return this.circuit.isTripped();
  }

  async _completeSemanticVerification(messages, verifierModel, { purpose = 'semantic-verify-single' } = {}) {
    return requestSemanticVerification(messages, verifierModel, purpose, {
      hasDedicatedChain: () => this.semanticVerifierChain.length > 0,
      callDedicated: (input, usage) => this._callConfiguredFoldChain(input, this.foldMaxTokens, usage, this.semanticVerifierChain),
      callMain: (...args) => this._callApi(...args),
      primaryName: () => this.providers[0]?.name,
      model: () => this.model,
      logUsage: (usage, info) => this._logUsage(usage, info),
      log: message => this.log(message),
    });
  }

  _createAgyMain(opts) {
    return createOpenRouterAgy(this, opts);
  }

  async maintainMemoryCards(options) {
    return bridgeMemory.maintainMemoryCards(this, options);
  }

  async maintainSemanticPackets(packetIds) {
    return semanticRuntime.maintainSemanticPackets(this, packetIds);
  }

  async maintainSemanticMemory() {
    return semanticRuntime.maintainSemanticMemory(this);
  }

  enqueueFoldedRounds(rounds) {
    return bridgeMemory.enqueueMemoryRounds(this, rounds);
  }

  async organizeFoldedRounds(rounds) {
    return bridgeMemory.organizeFoldedRounds(this, rounds);
  }

  runMemoryFoldOnce(foldCommitId = null) {
    return foldHistory.runMemoryFoldOnce(this, foldCommitId);
  }

  hasMemoryFoldCommit(foldCommitId) {
    return foldHistory.hasMemoryFoldCommit(this, foldCommitId);
  }

  recoverMemoryFoldRounds(foldCommitId) {
    return foldHistory.recoverMemoryFoldRounds(this, foldCommitId);
  }

  _verifiedLookupIdentity(args = {}) {
    return semanticRuntime.verifiedLookupIdentity(args);
  }

  _verifiedLookupSourceVersion() {
    return semanticRuntime.verifiedLookupSourceVersion(this);
  }

  lookupVerifiedMemory(args = {}) {
    return semanticRuntime.lookupVerifiedMemory(this, args);
  }

  async processVerifiedLookup(args = {}) {
    return semanticRuntime.processVerifiedLookup(this, args);
  }

  writeMemoryContextSnapshot() {
    return bridgeMemory.writeMemoryContextSnapshot(this);
  }

  _readMemoryContextSnapshot() {
    return bridgeMemory.readMemoryContextSnapshot(this);
  }

  async _proofreadFoldSummary(payload) {
    return foldHistory.proofreadFoldSummaryWithClient(this, payload);
  }

  async _correctFoldSummary(payload) {
    return foldHistory.correctFoldSummaryWithClient(this, payload);
  }

  queueSemanticPartialReview(packetId) {
    return semanticRuntime.queueSemanticPartialReview(this, packetId);
  }

  async maintainLegacyMemoryCards() {
    return bridgeMemory.maintainLegacyMemoryCards(this);
  }

  invalidateMemoryCards(targets, reason) {
    return bridgeMemory.invalidateMemoryCards(this, targets, reason);
  }

  _semanticUserEntityId(context) {
    return resolveSemanticUserEntity(context, this.ownerIds, this.semanticEntityResolver);
  }

  _buildSemanticPacket(context, userText, assistantText) {
    if (!this.semanticMemory) return null;
    return buildSemanticTurnPacket(context, userText, assistantText, {
      conversationId: this.semanticConversationId,
      resolveUserEntity: observed => this._semanticUserEntityId(observed),
    });
  }

  async listModels(stationKey) {
    return this._withProviderRequestAccounting('model-list', () => listProviderModels(stationKey, {
      providers: this.providers, providerRegistry: this.providerRegistry,
    }));
  }

  async probeModel(model, purpose = 'model-probe') {
    return this._withProviderRequestAccounting(purpose, () => probeProviderModel(model, purpose, {
      mainProvider: this.providers[0], foldEndpoint: this.foldEndpoint,
      resolveCrossStation: spec => this._resolveCrossStation(spec),
      logUsage: (usage, meta) => this._logUsage(usage, meta),
    }));
  }

  setModel(target, model) {
    return activeProviderStateFor(this).setModel(target, model);
  }

  describeModels() {
    return describeConfiguredModels(this, () => this.groupRouteHealth.describe());
  }

  async resetConversation(requestContext = null) {
    return resetSession(this.history, requestContext);
  }

  async initConversation(summary, requestContext = null) {
    await writeSessionSummary(this.history, summary, requestContext, 'init');
  }

  async replaceConversation(summary, requestContext = null) {
    return writeSessionSummary(this.history, summary, requestContext, 'replace');
  }

  async rewindLastTurn(requestContext = null) {
    return rewindSession(this.history, requestContext, () => {
      const semantic = this.semanticMemory;
      return semantic && ((packetId, reason) => semantic.invalidatePacket(packetId, reason));
    });
  }

  beginMaintenance(options) {
    let stoppingProbe;
    if (this.memoryRuntimeRole === 'worker') stoppingProbe = this.helperQuota.stopProbe(options);
    else this.helperQuota.pause();
    this.groupRouteHealth.cancelProbe();
    return stoppingProbe;
  }

  // 只重启桥时引擎进程不退出，维护态必须能解除，
  // 否则额度探测和群链 30 秒恢复试探从此停着，群链冷却后再也回不到首选。
  endMaintenance() {
    if (this.helperQuota.resume()) this.groupRouteHealth.scheduleRecovery();
  }

  async drain() {
    await this.beginMaintenance();
    await this.helperQuota.drain();
  }

  close() {
    this.circuitRecovery?.close();
    this.helperQuota.close(() => this.groupRouteHealth.cancelProbe());
    this.history?.close?.();
    // 无常驻连接/子进程；这里只把派生 causal index 原子落盘。
  }

  _loadPersona() {
    return loadForegroundPersona(this.personaPath, message => this.log(message));
  }

  _partsToOpenAiContent(parts) {
    return formatForegroundParts(parts);
  }

  async recoverCommittedAsk(requestContext) {
    return recoverCommittedSessionResponse(this.history, requestContext,
      context => this.communicationRuntime?.foreground(context));
  }

  async ask(parts, onChunk = null, requestContext = null, onResultMeta = null) {
    return askThroughForeground(this, parts, onChunk, requestContext, onResultMeta);
  }

  _recordForegroundOwnerStatus(context, modelUserText) {
    return recordForegroundOwnerStatus(this, context, modelUserText);
  }

  async _rerollSafetyCandidate(messages, context, sequence, phase) {
    return requestReplacement(messages, context, sequence, phase, {
      order: routing => this._providerOrder(routing),
      providers: () => this.providers,
      disabledProviders: () => this.dmDisabledProviders,
      request: (...args) => this._runToolLoop(...args),
      log: message => this.log(message),
    });
  }

  async _acceptNonSafetyCandidate(messages, candidate, context, state, phase) {
    return reviewProviderCandidate(messages, candidate, context, state, phase, {
      retry: (...args) => this._rerollSafetyCandidate(...args),
      log: this.log?.bind(this),
      notify: message => this.notify(message),
    });
  }

  _stabilizeCandidate(messages, initialCandidate, context) {
    return stabilizeTurnCompletion(messages, initialCandidate, context, {
      review: (...args) => this._acceptNonSafetyCandidate(...args),
      request: (...args) => this._runToolLoop(...args),
      log: message => this.log(message),
      outputGuard,
    });
  }

  _stripProviderWrapperCandidate(candidate, phase = 'candidate') {
    return stripProviderWrapperCandidate(this.log?.bind(this), candidate, phase);
  }

  _repairResponseContract(messages, initialCandidate, context) {
    return repairTurnResponseContract(messages, initialCandidate, context, {
      request: (...args) => this._runToolLoop(...args),
      stabilize: (...args) => this._stabilizeCandidate(...args),
      log: this.log?.bind(this),
      outputGuard,
    });
  }

  async _runToolLoop(messages, onContent, activeTools = this.tools, requestContext = null, sameTurn = null) {
    return runOpenRouterToolLoop(this, groupRouteHealthFor(this), isSafetyBlockedFinishReason, {
      messages, onContent, activeTools, requestContext, sameTurn,
    });
  }

  async _executeToolCall(call, toolsByName = this.toolsByName, requestContext = null, onExecute = null) {
    return executeRegisteredTool(call, toolsByName, requestContext, onExecute);
  }

  // 上游审核顶替（HTTP 200 + 安全类 finish_reason）在折叠/核验链里
  // 会被当作这一档失败、换下一档，但这一次请求已经计费。以前在 _logUsage 之前就抛错，
  // 账本里看不到这些花费；这里先记一行（purpose 带 -safety-blocked 后缀），再照常抛。
  _logSafetyBlockedUsage(data, usagePurpose, provider, model) {
    const finishReason = data?.choices?.[0]?.finish_reason;
    if (!isSafetyBlockedFinishReason(finishReason)) return;
    try {
      this._logUsage(data?.usage, {
        purpose: `${usagePurpose || 'fold'}-safety-blocked`,
        provider,
        model,
      });
    } catch (_) { /* 记账失败不影响换档 */ }
  }

  _providerOrder({ disabledProviderNames = null } = {}) {
    return activeProviderStateFor(this).order(disabledProviderNames);
  }

  _markActiveProvider(index) {
    return activeProviderStateFor(this).markActive(index);
  }

  _resolveCrossStation(spec) {
    return activeProviderStateFor(this).resolveCrossStation(spec);
  }

  async _callCrossStation(route, messages, tools, routing = {}) {
    return chatTransportFor(this).crossStation(route, messages, tools, routing);
  }

  async _callApi(messages, tools, modelOverride = null, routing = {}) {
    return chatTransportFor(this).json(messages, tools, modelOverride, routing);
  }

  static _foldInputChars(messages) {
    return foldInputChars(messages);
  }

  async _withFoldEndpointPermit(purpose, attempt, operation, inputChars = null, maxWaitMs = 0) {
    this.foldEndpointPermitPool ||= new AsyncPermitPool(1);
    return withFoldEndpointPermit(this.foldEndpointPermitPool, message => this.log(message),
      purpose, attempt, operation, inputChars, maxWaitMs);
  }

  _configuredFoldCandidate(spec) {
    return resolveFoldCandidate(spec, this.providerRegistry, this.foldEndpoint);
  }

  async _callConfiguredFoldEndpoint(candidate, messages, maxTokens, purpose, remainingMs) {
    return requestConfiguredEndpoint(this, assertFoldNotSafetyBlocked, { candidate, messages, maxTokens, purpose, remainingMs });
  }

  async _callConfiguredFoldProvider(candidate, messages, maxTokens, purpose, remainingMs) {
    return requestConfiguredProvider(this, assertFoldNotSafetyBlocked, { candidate, messages, maxTokens, purpose, remainingMs });
  }

  async _callConfiguredFoldChain(messages, maxTokens, purpose, chain = this.foldModelChain) {
    return dispatchConfiguredChain(this, messages, maxTokens, purpose, chain);
  }

  async _callFoldApi(messages, options) {
    return dispatchFold(this, assertFoldNotSafetyBlocked, messages, options);
  }

  async _callApiStreaming(messages, tools, onContent, modelOverride = null, routing = {}) {
    return chatTransportFor(this).stream(messages, tools, onContent, modelOverride, routing);
  }

  async _withProviderRequestAccounting(purpose, operation) {
    return withModelOutbound(this.modelOutbound, () => accountProviderRequests(purpose, operation, {
      owner: this,
      resolveProvider: url => accountingProvider(url, this.providers, this.foldEndpoint, this.providerRegistry),
      append: record => this._appendProviderRequest(record),
    }));
  }

  _appendProviderRequest(record) {
    return appendProviderRequest(record, this.usageLogFile, message => this.log(message));
  }

  _logUsage(usage, meta = {}) {
    return recordUsage(usage, meta, this.usageLogFile, () => this.providers[this.activeProviderIndex]);
  }

  _logProviderTimeline(timeline, outcome, errorCode = null, context = null) {
    return recordTimeline(timeline, outcome, errorCode, context, this.providerTimelineLogFile, message => this.log(message));
  }
}

module.exports = {
  OpenRouterClient,
  describeCardRequestShape,
  assertFoldNotSafetyBlocked,
  describeProviderError,
  isTimeoutProviderError,
  backgroundFetchInit,
  backgroundDispatcher,
  ConversationHistory,
  buildReadFileTool,
  buildWriteDiaryTool,
  createIdleTimeout,
  estimateTokens,
  inspectSemanticFullCutover,
  // 导出给探针：工具级反例必须踩真实构建器，不能测影子实现
  buildRecallEventTool,
  buildSearchMemoryTool,
  statusOwnerMessages,
  parseSseProviderPayload, // 给探针踩真实的兜底解析
};

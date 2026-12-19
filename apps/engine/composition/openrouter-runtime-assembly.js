// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../../core/contracts/runtime-identity.cjs');

const { activeProviderStateFor } = require('../../../providers/routing/active-provider-state.js');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createConversationHistory } = require('./conversation-history-composition.js');
const { readMemoryContextOptions, createBridgeMemoryParts, createBridgeMemoryCards } = require('./bridge-memory-composition.js');
const { HelperQuotaRuntime } = require('../../../providers/helpers/helper-quota-runtime.js');
const { roundContextMessages } = require('../../../core/history/round-context-projection');
const { renderLegacyGroupUserForContext } = require('../../../channels/telegram/group/group-prompt.js');
const { readToolRoots, createToolResultLedger, registerBridgeTools } = require('../../../tools/bridge-tool-registration.js');
const { createOwnerAlerter } = require('../../../channels/telegram/transport/owner-alert.js');
const { deployRoot } = require('../../../core/config/deploy-root.js');
const { renderAssistantForContext } = require('./turn-ports-composition.js');
const { DM_TURN_FORMAT_REMINDER } = require('../../../core/turn/turn-message-view.js');
const { AsyncPermitPool } = require('../../../providers/helpers/fold-permit-pool.js');
const { CircuitBreaker } = require('../../../providers/routing/provider-circuit-breaker.js');
const { createCircuitRecovery, createNetworkProbe, stationOrigins } = require('../../../providers/routing/provider-circuit-recovery.js');
const { currentModelOutbound } = require('../../../core/transport/model-outbound.js');
const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');
const { GroupRouteHealth } = require('../../../providers/routing/provider-group-route-health.js');
const { ProviderChatTransport } = require('../../../providers/openai-compatible/provider-chat-transport.js');
const { readProviderTopology, readProviderRequestLimits } = require('../../../providers/routing/provider-configuration.js');
const { FoldRouteHealth } = require('../../../providers/helpers/fold-route-health.js');
const { createLocalRecall } = require('../../../memory/recall/local-memory.js');

const groupHealthByClient = new WeakMap();
function groupRouteHealthFor(client) {
  let health = groupHealthByClient.get(client);
  if (!health) {
    health = new GroupRouteHealth({
      primary: () => client.groupModel,
      chain: () => client.groupModelChain,
      head: () => client.providers?.[0],
      resolve: route => client._resolveCrossStation(route),
      probeIntervalMs: () => client.groupRecoveryProbeMs,
      probe: (route, purpose) => client.probeModel(route, purpose),
      closed: () => client.helperQuota?.closed,
      paused: () => client.helperQuota?.paused,
      log: message => client.log(message),
    });
    groupHealthByClient.set(client, health);
  }
  return health;
}

const chatTransports = new WeakMap();
function chatTransportFor(client) {
  let transport = chatTransports.get(client);
  if (!transport) {
    transport = new ProviderChatTransport({
      providers: () => client.providers,
      maxAttempts: () => client.providerMaxAttempts,
      requestTimeout: () => client.requestTimeoutMs,
      streamTimeout: () => client.timeoutMs,
      resolve: spec => client._resolveCrossStation(spec),
      order: routing => client._providerOrder(routing),
      markActive: index => client._markActiveProvider(index),
      groupHealth: () => client.groupRouteHealth,
      account: (purpose, operation) => client._withProviderRequestAccounting(purpose, operation),
      assertQuota: spec => client.helperQuota.assertAdmission(spec),
      recordQuota: (spec, error) => client.helperQuota.record(spec, error),
      log: message => client.log(message),
      logUsage: (usage, meta) => client._logUsage(usage, meta),
    });
    chatTransports.set(client, transport);
  }
  return transport;
}

const foldRouteHealthOwners = new WeakMap();

function foldRouteHealthFor(client) {
  let health = foldRouteHealthOwners.get(client);
  if (!health) {
    health = new FoldRouteHealth({
      endpoint: () => client.foldEndpoint,
      endpointThreshold: () => client.foldEndpointFailureThreshold,
      endpointCooldownMs: () => client.foldEndpointCooldownMs,
      tierThreshold: () => client.foldTierTripThreshold,
      tierCooldownMs: () => client.foldTierCooldownMs,
      log: message => client.log(message),
    });
    foldRouteHealthOwners.set(client, health);
  }
  return health;
}

// 没配 agyMain 时不加载 agy-main-executor.js，返回 null，ask 走原路。
// renderRound 用与 API 私聊相同的渲染；执行器负责去掉格式提醒中提及工具的那句。
function createOpenRouterAgy(client, opts) {
  if (!opts.agyMain) return null;
  const { createSwitchJournal, journalPath } = require('../../../providers/agy/switch-journal/store.js');
  return require('../../../providers/agy/executor/agy-main-executor.js').createAgyMainExecutor({
    host: client, config: opts.agyMain, clientFactory: opts.agyClientFactory, historyFile: opts.historyFile,
    renderRound: (round) => roundContextMessages(round, renderLegacyGroupUserForContext, renderAssistantForContext, { labelPrivateRounds: false }),
    dmTurnReminder: DM_TURN_FORMAT_REMINDER,
    openSwitchJournal: (dir, log) => createSwitchJournal({ file: journalPath(dir), log }),
  });
}

function installCircuitRecovery(client) {
  client.networkReachable = createNetworkProbe({
    origins: () => stationOrigins(client.providers),
    request: (...args) => (client.modelOutbound || currentModelOutbound()).request(...args),
  });
  client.circuitRecovery = createCircuitRecovery({
    circuit: client.circuit, reachable: client.networkReachable, log: message => client.log(message),
    onRecovered: trip => {
      const text = requirePersonaSection('ui').providerCircuitRecovered?.(requirePersonaSection('names'), trip.trippedAt);
      return text && client.notify(text);
    },
  });
  client.circuitRecovery.watch();
}

function initializeOpenRouterClient(client, opts) {
  const { foldEndpointMaxConcurrency, ...providerTopology } = readProviderTopology(opts);
  Object.assign(client, providerTopology);
  groupRouteHealthFor(client);
  activeProviderStateFor(client);
  // semantic sidecar、legacy card 与 conversation fold 是三条独立调度路径；它们
  // 可以同时进入同一个专用端点。站点实测串行/3 并发稳定、6 并发出现同型 500，
  // 上游阈值未知，因此在唯一资源入口做 FIFO 限流，而不是让每个调用方各自猜。
  client.foldEndpointPermitPool = new AsyncPermitPool(foldEndpointMaxConcurrency);
  client.diaryDir = opts.diaryDir || null;
  const defaultPersona = path.join(os.homedir(), '.gemini', 'GEMINI.md');
  client.personaPath = opts.personaPath || (fs.existsSync(defaultPersona) ? defaultPersona : null);
  Object.assign(client, readProviderRequestLimits(opts));
  client.log = opts.log || console.log;
  client.notify = opts.notify || (async () => {});
  client.onThoughtDelivery = typeof opts.onThoughtDelivery === 'function' ? opts.onThoughtDelivery : null;
  client.usageLogFile = opts.usageLogFile || null;
  // 每一轮的尝试与决定落一份只追加的账，前端 Safety 重抽、换站经过从这里读。
  client.providerTimelineLogFile = opts.providerTimelineLogFile
    || (client.usageLogFile ? path.join(path.dirname(client.usageLogFile), '.provider-timeline.jsonl') : null);
  Object.assign(client, readToolRoots(opts));
  client.familyGroupId = opts.familyGroupId == null ? null : String(opts.familyGroupId);
  client.ownerIds = new Set((opts.ownerIds || []).map(String));
  Object.assign(client, readMemoryContextOptions(opts));
  // 折叠前核验连败 5 次时给用户的私聊发一条。
  // 走 engine 自己的出口，不碰 bridge.js（那个文件带着 owner 的改动不可动）。
  client.ownerAlert = createOwnerAlerter({
    rootDir: deployRoot(),
    ownerIds: [...client.ownerIds],
    log: (message) => client.log(message),
  });
  client.semanticMemoryMode = String(opts.semanticMemoryMode || 'off');
  // 关闭折叠前后的逐句语义核验。它的日用量超过折叠的两倍，
  // 结果既不进上下文、查询工具也没人调；准确性由「折叠校对（原话对摘要）」和「日卡补缺（摘要对日卡）」两道把关。
  // 语义记忆对象照旧保留：加载清单、记忆服务页面还在用；旧的核验数据不动。
  client.semanticFoldVerify = opts.semanticFoldVerify !== false;
  client.semanticConversationId = String(
    opts.semanticConversationId || runtimeName('mainConversationId'),
  );

  if (!opts.historyFile) throw new Error('OpenRouterClient 缺少 historyFile');
  if (!opts.circuitFile) throw new Error('OpenRouterClient 缺少 circuitFile');

  const { memoryPolicy, semanticEntities, memoryFoldLogDir, semanticMemoryDir, ...memoryParts } = createBridgeMemoryParts(opts, {
    semanticMode: client.semanticMemoryMode,
    extractorModel: client.foldEndpoint?.model || client.foldModel, log: client.log,
    fold: (...args) => client._callFoldApi(...args),
    verify: (messages, options) => client._completeSemanticVerification(messages, opts.semanticVerifierModel, options),
  });

  Object.assign(client, memoryParts);
  client.history = createConversationHistory(opts, {
    foldTimeoutMs: client.backgroundTimeoutMs, foldModel: client.foldModel, apiKey: client.apiKey,
    backendUrl: client.backendUrl, fold: messages => client._callFoldApi(messages), ownerAlert: client.ownerAlert,
    followups: () => client.followups, semanticMode: client.semanticMemoryMode, semanticMemory: () => client.semanticMemory,
    verifyBeforeFold: client.semanticFoldVerify, proofread: payload => client._proofreadFoldSummary(payload),
    correct: payload => client._correctFoldSummary(payload), memoryPolicy, memoryFoldLogDir, semanticEntities,
    renderAssistant: renderAssistantForContext, runtimeRole: client.memoryRuntimeRole, log: client.log,
  });
  client.toolResultLedger = createToolResultLedger(opts.historyFile, semanticMemoryDir, client.memoryRuntimeRole);
  // 进程重启后，把上次没验上的那几条摘要重新排上冷却重试 ——
  // 「直到验成功」不能因为一次重启就静默作废。落盘的摘要本身就是待办清单。
  // 旧的补验恢复器会在持有 history 的进程里起定时器并回写摘要。聊天与 worker
  // 分进程后它会造成双写竞争，现已停用；新折叠在 worker job 内完成当次语义核验。
  client.circuit = new CircuitBreaker({ circuitFile: opts.circuitFile, log: client.log });
  // 保险丝只有聊天引擎一处认领：worker 共用这个文件，不替它合闸。
  if (client.memoryRuntimeRole === 'chat') installCircuitRecovery(client);
  client.memoryCards = createBridgeMemoryCards(opts, {
    history: client.history, memoryFoldLogDir, memoryPolicy,
    fold: messages => client._callFoldApi(messages),
    readFollowups: client.followups ? () => client.followups.renderOpen() : null,
    log: client.log, traceLog: line => client.log(line),
  });

  Object.assign(client, registerBridgeTools(opts, {
    readFileRoots: client.readFileRoots, agentWorkspaceRoots: client.agentWorkspaceRoots,
    usageLogFile: client.usageLogFile, diaryDir: client.diaryDir, toolResultLedger: client.toolResultLedger,
    memoryCards: client.memoryCards, memoryFoldLogDir, memoryPolicy,
    readEvents: () => client.memoryCards.eventCards.effectiveEvents(),
    lookupVerified: args => client.lookupVerifiedMemory(args),
    selectEvent: messages => client._callFoldApi(messages, { maxTokens: 1500, usagePurpose: 'recall-select' }),
    log: client.log, onDiagnostic: line => client.log(line),
  }));
  client.localRecall = opts.tetherLocalRecall && client.memoryService.type === 'none' && opts.memoryCardDir
    ? createLocalRecall({ cardDir: opts.memoryCardDir, foldDir: memoryFoldLogDir, files: memoryPolicy.files }) : null;
  client.helperQuota = new HelperQuotaRuntime({
    file: opts.helperQuotaFile || process.env.HELPER_QUOTA_FILE
      || path.join(path.dirname(opts.historyFile), 'helper-quota.sqlite3'),
    account: (purpose, operation) => client._withProviderRequestAccounting(purpose, operation),
    log: message => client.log(message),
  });
  // 主回复后端开关（用户私聊交给 agy 常驻会话出第一稿），逻辑全在 agy-main-executor.js。
  client.agyMain = client._createAgyMain(opts);
  client.helperQuota.startProbeTimer();
  for (const spec of [...client.foldModelChain, ...client.semanticVerifierChain]) {
    const candidate = client._configuredFoldCandidate(spec);
    if (candidate?.provider?.url) client.helperQuota.register(candidate);
  }
  if (client.foldEndpoint) client.helperQuota.register({station:'fold-endpoint',model:client.foldEndpoint.model,provider:client.foldEndpoint});
  for (const provider of client.providers) client.helperQuota.register({station:provider.name,model:provider.foldModel,provider});
  // 此身份与 Hub 请求头共用固定值。只写身份，地址和凭据均不进入日志。
  const principal = client.memoryService.principal;
  if (client.memoryRuntimeRole === 'chat' && principal && /^[\w.:-]+$/.test(principal)) {
    client.log(`[hub-recall] principal=${principal}`);
  }
}

module.exports = { initializeOpenRouterClient, groupRouteHealthFor, foldRouteHealthFor, chatTransportFor, createOpenRouterAgy };

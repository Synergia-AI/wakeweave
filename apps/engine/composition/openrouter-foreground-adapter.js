// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const fs = require('node:fs');
const { appendStatusSpool } = require('../../../memory/cards/status/status-card.js');
const { statusOwnerMessages } = require('../../../memory/context/owner-status-evidence.js');
const { normalizeRequestContext } = require('../../../core/turn/request-context.js');
const { currentHeartbeatUsage, withHeartbeatUsage } = require('../../../core/turn/heartbeat-usage-context');
const { heartbeatRuntime } = require('../../../core/turn/heartbeat-context');
const { DM_COMPLETION_MARKER_MIN_CHARS } = require('../../../core/turn/turn-completion.js');
const { runForegroundTurn } = require('../../../core/turn/foreground-turn.js');
const {
  outputGuard, renderAssistantForContext, drawing, memoryContext, createTurnTools, createContextContributors,
} = require('./turn-ports-composition.js');

// OpenRouter/AGY client adapter. The turn coordinator sees only the
// individual owners and never receives the bridge client itself.

function loadForegroundPersona(personaPath, log) {
  if (!personaPath) return '';
  try {
    return fs.readFileSync(personaPath, 'utf8');
  } catch (error) {
    log(`[persona] 读取失败，使用空人格继续：${diagnosticError(error)}`);
    return '';
  }
}

// parts 沿用桥现有的通用格式：[{type:'text', text}] / [{type:'image', data, mimeType}]
// 内部转成 OpenAI 风格 content parts（不加任何"忽略安全设置"类元指令）
function formatForegroundParts(parts) {
  return parts.map((part) => {
    if (part.type === 'image') {
      return { type: 'image_url', image_url: { url: `data:${part.mimeType || 'image/jpeg'};base64,${part.data}` } };
    }
    return { type: 'text', text: part.text || '' };
  });
}

function recordForegroundOwnerStatus(client, context, modelUserText) {
  const ownerMessages = statusOwnerMessages(context, {
    ownerIds: client.ownerIds, ring: (client._statusRecentByChat ??= new Map()), modelUserText,
    nowIso: new Date(client.now?.() ?? Date.now()).toISOString(),
  });
  for (const message of ownerMessages) {
    if (appendStatusSpool(client.statusCardDir, { chatId: context.chatId, ...message })) continue;
    const now = client.now?.() ?? Date.now();
    if (now >= (client._nextStatusSpoolWarningAt ?? 0)) {
      client._nextStatusSpoolWarningAt = now + 60_000;
      client.log('[status-spool] 写入失败，请检查状态卡目录权限和剩余空间');
    }
  }
}

// onChunk 是可选的流式回调（{kind:'content'|'log', text} 分段回调，见 chunk-emitter.js）。
// 群聊/终端等不想要流式效果的调用方不传，走跟以前完全一样的一次性返回；只有传了
// onChunk 才切到流式请求 + 分段推送，两条路径互不影响，不会动到群聊现有行为。
async function askThroughForeground(client, parts, onChunk, requestContext, onResultMeta) {
  const context = normalizeRequestContext(requestContext || {}, { allowLegacy: true });
  const autonomous = heartbeatRuntime(context);
  if (!autonomous && (context.source === 'heartbeat' || context.responseContract === 'heartbeat_actions_v1')) {
    throw new Error('Heartbeat ask requires engine capability');
  }
  if (autonomous && currentHeartbeatUsage() !== autonomous) {
    return withHeartbeatUsage(autonomous, () => client.ask(parts, onChunk, context, onResultMeta));
  }
  const turnTools = createTurnTools({ ownerIds: () => client.ownerIds });
  return runForegroundTurn({ parts, onChunk, onResultMeta, context, autonomous }, {
    history: client.history,
    logger: { get sink() { return client.log; }, line: message => client.log(message) },
    activity: {
      track: task => client.helperQuota.track(task),
      notify: message => client.notify(message),
    },
    circuit: {
      isTripped: () => client.isTripped(),
      recordSuccess: () => client.circuit.recordSuccess(),
      recordFailure: (message, key, evidence) => client.circuit.recordFailure(message, key, evidence),
      offline: async () => await client.networkReachable?.() === false,
      awaitNetwork: () => { client.circuitRecovery?.watch(); return Boolean(client.circuit.networkTrip?.()); },
    },
    observations: {
      foreground: request => client.communicationRuntime?.foreground(request),
      formatParts: parts => client._partsToOpenAiContent(parts),
      get statusCardDir() { return client.statusCardDir; },
      contributors: createContextContributors({
        memoryService: client.memoryService, hubBase: () => client.hubBase,
        localRecall: client.localRecall, statusCardDir: () => client.statusCardDir,
      }),
      now: () => client.now?.() ?? Date.now(),
      readPersona: () => client._loadPersona(),
      recordStatus: (request, modelUserText) => client._recordForegroundOwnerStatus(request, modelUserText),
    },
    tools: {
      get ownerIds() { return client.ownerIds; },
      get regular() { return client.tools; },
      get agent() { return client.agentTools; },
      get policy() { return client.toolPolicy; },
      get workspaceRoots() { return client.agentWorkspaceRoots; },
      get searchMemoryTool() { return client.searchMemoryTool; },
      get recallEventTool() { return client.recallEventTool; },
      get searchCodeTool() { return client.searchCodeTool; },
      isOwnerTurn: context => turnTools.isOwnerTurn(context),
      drawing,
    },
    routing: {
      get groupModel() { return client.groupModel; },
      get providers() { return client.providers; },
      get registry() { return client.providerRegistry; },
      get privateStreaming() { return client.privateStreaming; },
      get agy() { return client.agyMain; },
      runToolLoop: (...args) => client._runToolLoop(...args),
      stabilize: (...args) => client._stabilizeCandidate(...args),
      repair: (...args) => client._repairResponseContract(...args),
      logTimeline: (...args) => client._logProviderTimeline(...args),
      completionMarkerMinChars: DM_COMPLETION_MARKER_MIN_CHARS,
      outputGuard,
    },
    view: { renderAssistant: renderAssistantForContext },
    memory: {
      get enabled() { return Boolean(client.semanticMemory); },
      hasVerifiedCards: () => Boolean(client.semanticMemory?.effectiveCards()),
      readSnapshot: () => client._readMemoryContextSnapshot(),
      get cards() { return client.memoryCards; },
      get targetTokens() { return client.memoryContextInputTargetTokens; },
      get followups() { return client.followups; },
      buildPacket: (...args) => client._buildSemanticPacket(...args),
      buildContext: args => memoryContext.buildContext(args),
    },
  });
}

module.exports = { askThroughForeground, loadForegroundPersona, formatForegroundParts, recordForegroundOwnerStatus };

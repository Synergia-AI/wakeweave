// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const { runToolLoop } = require('../../../core/turn/turn-tool-loop.js');
const { noteProviderDecision } = require('../../../core/turn/provider-turn-timeline.js');
const { DM_COMPLETION_MARKER_MIN_CHARS } = require('../../../core/turn/turn-completion.js');
const { outputGuard, createTurnProvider, createTurnTools, drawing } = require('./turn-ports-composition.js');

// Bind the existing tool registry and its ledger to the provider turn loop.
// The invocation uses only the map selected by that turn, never global lookup.

// 五.1：完整 tool loop——带 tools 请求 → 收 tool_calls → 执行 → role:tool 传回 → 再请求，直到拿到最终文字
function runOpenRouterToolLoop(client, health, isBlockedFinish, { messages, onContent, activeTools, requestContext, sameTurn }) {
  const transport = {
    call: (...args) => client._callApi(...args),
    stream: (...args) => client._callApiStreaming(...args),
  };
  const note = (kind, detail) => noteProviderDecision(requestContext, kind, detail);
  const group = {
    get downUntil() { return health.downUntil; },
    get primary() { return client.groupModel; },
    timeoutMs: () => client.groupSlowTimeoutMs,
    select: (...args) => health.select(...args),
    scheduleRecovery: () => health.scheduleRecovery(),
    get requestedRoute() { return requestContext?.modelOverride; },
    modelChain: () => client.groupModelChain,
    resolveRoute: route => client._resolveCrossStation(route),
    rememberFailure: (route, error) => health.rememberFailure(route, error),
    clearFailure: route => health.clearFailure(route),
    coolingUntil: route => health.coolingUntil(route),
    note,
    log: message => client.log(message),
    exhausted: error => health.exhaust(error, note),
  };
  const main = {
    get providers() { return client.providers; },
    get disabledProviders() { return client.dmDisabledProviders; },
    get hedgeAfterMs() { return client.privateHedgeAfterMs; },
    get activeProviderIndex() { return client.activeProviderIndex; },
    get model() { return client.model; },
  };
  const turnTools = createTurnTools({ ownerIds: () => client.ownerIds });
  const toolPort = {
    get ledger() { return client.toolResultLedger; },
    execute: (...args) => client._executeToolCall(...args),
    log: message => client.log(message),
    isOwnerTurn: context => turnTools.isOwnerTurn(context),
    evidence: (toolName, result) => turnTools.evidence(toolName, result),
    drawing,
  };
  return runToolLoop(messages, onContent, activeTools, requestContext, sameTurn, {
    transport: { log: toolPort.log, logUsage: (usage, metadata) => client._logUsage(usage, metadata) },
    group, main, toolPort,
    isBlockedFinish,
    provider: createTurnProvider({ transport, group }),
    outputGuard,
    completionMarkerMinChars: DM_COMPLETION_MARKER_MIN_CHARS,
  });
}

async function executeRegisteredTool(call, toolsByName, requestContext, onExecute) {
  const name = call.function?.name;
  const tool = toolsByName.get(name);
  if (!tool) return { error: `未知工具：${name}` };
  if (typeof tool.execute !== 'function') return { error: `工具没有可执行实现：${name}` };
  let args;
  try {
    args = JSON.parse(call.function.arguments || '{}');
  } catch (error) {
    return { error: `工具参数不是合法 JSON：${diagnosticError(error)}` };
  }
  try {
    if (onExecute) onExecute();
    return await tool.execute(args, requestContext);
  } catch (error) {
    return { error: `工具执行失败：${diagnosticError(error)}` };
  }
}

module.exports = { runOpenRouterToolLoop, executeRegisteredTool };

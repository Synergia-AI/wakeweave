// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { estimateTokens } = require('../text/token-estimate.js');
const { renderTurnToolRules, selectTurnTools } = require('./turn-tool-capabilities.js');
const { describeTurnContext } = require('./turn-context-accounting.js');
const { turnFormatRules, renderTurnHistory, appendTurnUser } = require('./turn-message-view.js');
const { toolLoopCausalHash } = require('./tool-loop-evidence.js');
const { createProviderAttemptTimeline } = require('./provider-turn-timeline.js');

// Read, render and budget the model request. None of the derived control/recall
// text produced here is a source message or becomes durable history.
async function prepareForegroundContext({ context, autonomous, communication, userContent, userTextForHistory }, {
  history, observations, routing, tools, memory, logger, view,
}) {
  const persona = observations.readPersona();
  const { rounds, summaryHistory } = history.getData();

  // A heartbeat supplies its own query; explicit null disables auto recall.
  // Rendered recall travels with this request only, never in the conversation record.
  const recallText = context.recallQuery === undefined ? userTextForHistory : context.recallQuery;
  // 召回、状态卡、手表、关怀由入口注入的贡献者给（core/contracts/context-contributor.js、memory-recall.js）；没配 Hub 时 recall 是 null。
  const { contributors } = observations;
  const turn = { context, autonomous, ownerIds: tools.ownerIds, recallText, log: logger.sink };
  const { block: recalledBlock, receipt: recallReceipt } = contributors.recall && recallText
    ? await contributors.recall.contribute(turn)
    : { block: '', receipt: null };

  const ownerToolTurn = tools.isOwnerTurn(context);
  const { searchMemoryTool, recallEventTool, searchCodeTool } = tools;
  const bridgeToolRules = renderTurnToolRules({
    context, autonomous, ownerToolTurn, searchMemoryTool, recallEventTool, searchCodeTool,
    toolPolicy: tools.policy, agentWorkspaceRoots: tools.workspaceRoots,
  });
  // （私聊 replies JSON 泄漏修复的预防层）：历史里大量群聊轮次的
  // JSON 输出会把模型的输出习惯带偏——非群聊请求显式注入一句边界提醒。
  const isGroupRequest = context.trustZone === 'family_group' || context.trustZone === 'external_group';
  // 群聊模型分路：群聊走快模型对齐群聊节奏，私聊保持
  // 主模型深度。只在配置了 groupModel 时生效，透传给 tool loop / 契约纠正轮。
  const baseLoopContext = isGroupRequest && routing.groupModel
    ? { ...context, modelOverride: routing.groupModel }
    : context;
  const providerAttemptTimeline = createProviderAttemptTimeline(() => ({
    providers: routing.providers, providerRegistry: routing.registry,
  }), context);
  const loopContext = { ...baseLoopContext, providerAttemptTimeline };
  const { dmFormatRule, groupModeRules } = turnFormatRules({
    autonomous, isGroupRequest, now: () => observations.now(),
  });
  const activeTools = selectTurnTools({
    context, ownerIds: tools.ownerIds, ownerToolTurn, isGroupRequest, autonomous, communication,
    tools: tools.regular, agentTools: tools.agent, searchMemoryTool, recallEventTool, searchCodeTool,
    drawingForTurn: tools.drawing.toolForTurn,
  });
  const communicationBlock = communication ? `\n\n【可用通信与未发稿件】\n${JSON.stringify(communication.tail)}` : '';
  const usesVerifiedCards = Boolean(memory.hasVerifiedCards());
  const statusBlock = contributors.status.contribute(turn);
  // 状态卡的固定规则（新版才有，旧版留在卡里）：放进稳定前缀，不跟着每次都变的卡走。
  const statusRules = statusBlock && typeof contributors.status.stableRules === 'function'
    ? String(contributors.status.stableRules() || '') : '';
  const watchBlock = await contributors.watch.contribute(turn);
  const careSystemBlock = contributors.care.contribute(turn);
  const { systemMessage, messages, renderedRoundTokens } = renderTurnHistory(rounds, isGroupRequest, view.renderAssistant);
  const reservedTokens = estimateTokens(
    persona + statusRules + statusBlock + bridgeToolRules + dmFormatRule + groupModeRules + communicationBlock
    + recalledBlock + watchBlock + careSystemBlock + userTextForHistory,
  ) + renderedRoundTokens + estimateTokens(JSON.stringify(activeTools.map((tool) => tool.definition)));
  const { memoryBlock, memoryManual, uncoveredSummaryBlock, followupBlock, compiledMemory } = memory.buildContext({
    readSnapshot: () => memory.readSnapshot(), usesVerifiedCards, summaryHistory,
    memoryCards: memory.cards, targetTokens: memory.targetTokens, reservedTokens,
    followups: memory.followups, recallEventTool, searchMemoryTool, log: (line) => logger.line(line),
  });
  // 群协议必须贴着 system 尾部。之前它被放在 10 万 token 级 memoryBlock 前面，
  // 快模型每次首答都按自然语言输出，只有末尾 repair prompt 才能纠正，形成 0/54
  // first-pass。私聊格式规则位置保持不变；瞬时群规则不会写入 history/transcript。
  // 状态卡（含「静默 X.X 小时」）和 Hub 召回每次调用都不同。
  // 以前状态卡夹在 persona 和十万 token 级 memoryBlock 之间，前缀缓存在它这里就断，
  // 实测命中率 1.9%。现在把这两块挪到 memoryBlock 之后，persona/规则/记忆这段稳定
  // 前缀可以被缓存；群协议仍贴 system 尾部（见上一条注释）。
  const systemContent = persona + bridgeToolRules + dmFormatRule + statusRules + memoryBlock + recalledBlock + statusBlock
    + watchBlock + careSystemBlock + communicationBlock + groupModeRules;
  systemMessage.content = systemContent;
  appendTurnUser(messages, { userContent, trustZone: context.trustZone, autonomous, isGroupRequest });
  const contextComponents = describeTurnContext({
    causalHash: toolLoopCausalHash(context), memoryBlock, compiledMemory, systemContent, renderedRoundTokens,
    userContent, activeTools, persona, bridgeToolRules, dmFormatRule, groupModeRules, recalledBlock,
    activeRoundCount: rounds.length,
  });
  logger.line(`[context-components] ${JSON.stringify(contextComponents)}`);
  const requestLoopContext = { ...loopContext, contextComponents };
  return {
    persona, rounds, bridgeToolRules, isGroupRequest, providerAttemptTimeline, loopContext, requestLoopContext,
    dmFormatRule, groupModeRules, activeTools, statusBlock, watchBlock, careSystemBlock,
    memoryBlock, memoryManual, uncoveredSummaryBlock, followupBlock, compiledMemory, recalledBlock, recallReceipt,
    messages, contextComponents,
  };
}

module.exports = { prepareForegroundContext };

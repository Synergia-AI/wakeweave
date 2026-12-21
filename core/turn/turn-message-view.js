// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { requirePersonaSection } = require('../contracts/persona-pack.js');
const { estimateTokens } = require('../text/token-estimate.js');
const { roundContextMessages } = require('../history/round-context-projection');
const { autonomousRoundContract } = require('./response-contract-registry.js');
const { groupModeSystemRules, groupTimeAnchor } = require('./group-prompt-text.js');
const { renderLegacyGroupUserForContext } = require('../history/legacy-group-history-view.js');
const { parseRepliesShape, SILENT_ROUND_TEXT } = require('./response-contracts.js');

// 群聊轮次的 assistant 在存储里是 {"replies":[...]} 协议 JSON（replay
// 和出站校验依赖原文，不能动存储）——但直接进模型上下文会当 few-shot 教材，把
// 私聊输出也带成 JSON。这里把"给模型看的视图"拆成纯文本：非 replies 形状原样
// 返回（绝不误伤正常回答），空 replies 渲染成一句自然语言（模型模仿它也只会
// 说人话，不会再学 JSON 手势）。折叠摘要的输入同样走这个视图，摘要里不再有
// 协议残渣。
// outputGuard（core/contracts/output-guard.js）由入口注入：引擎经 createAssistantContextRenderer 拿到一个只收正文的函数。
function renderAssistantForContext(assistantText, outputGuard) {
  const parsed = parseRepliesShape(assistantText);
  // 历史里已经存着的私聊回复带着写进正文的调用和残渣，他看见「以前就这么写」会越学越像。
  // 只在给模型看的这份上剥，存储原样不动。
  if (!parsed) return typeof assistantText === 'string' ? outputGuard.extractTextToolCalls(assistantText).text : assistantText;
  const texts = parsed.replies
    .map((reply) => outputGuard.extractTextToolCalls(String(reply?.text || '')).text.trim())
    .filter(Boolean);
  if (!texts.length) return SILENT_ROUND_TEXT;
  return texts.join('\n\n');
}

function createAssistantContextRenderer(outputGuard) {
  return (assistantText) => renderAssistantForContext(assistantText, outputGuard);
}

function turnFormatRules({ autonomous, isGroupRequest, now }) {
  const dmFormatRule = autonomous
    ? `\n\n【自主心跳输出合同】\n${autonomousRoundContract().outputPrompt()}\n本轮真实sourceIds：${JSON.stringify([...(autonomous.sourceIds || [])])}${autonomous.burst ? `\n\n${autonomous.burst.instruction}` : ''}`
    : isGroupRequest
    ? ''
    : '\n\n【本轮输出格式】\n这是私聊/终端对话，不是群聊——用自然语言直接回复，'
      + '绝不要输出 {"replies":[...]} 这类群聊协议 JSON。'
      + requirePersonaSection('dm').DM_REPLY_RULE
      + requirePersonaSection('dm').DM_LONG_REPLY_END;
  // 群聊规则后面贴每轮现算的日期锚，他才知道「今年」是哪年
  const groupModeRules = isGroupRequest ? `${groupModeSystemRules()}\n${groupTimeAnchor(now())}` : '';
  return { dmFormatRule, groupModeRules };
}

// renderAssistant：createAssistantContextRenderer 做出来的那个函数（前台端口 view.renderAssistant）。
function renderTurnHistory(rounds, isGroupRequest, renderAssistant) {
  // One transient model view for both the request and its token accounting.
  // Stored group replies retain their original wire format for replay and validation.
  const systemMessage = { role: 'system', content: '' };
  const messages = [systemMessage];
  let renderedRoundTokens = 0;
  for (const round of rounds) {
    for (const message of roundContextMessages(round, renderLegacyGroupUserForContext, renderAssistant, { labelPrivateRounds: isGroupRequest })) {
      messages.push(message);
      renderedRoundTokens += estimateTokens(message.content);
    }
  }
  return { systemMessage, messages, renderedRoundTokens };
}

function appendTurnUser(messages, { userContent, trustZone, autonomous, isGroupRequest }) {
  // 用户：他回私聊时常常忘了私聊的样子——丢【运行日志】、写成群聊短句挂角色表情、
  // 把历史里那坨心跳账（经历指标/驱动/角色的念头）照抄进回复。system 里的格式规则离这一轮隔着
  // 十几万字记忆，压不住；这句贴在人类这条消息后面，只给本轮看，不进历史。
  const turnUserContent = (!autonomous && !isGroupRequest && trustZone === 'dm')
    ? [...userContent, { type: 'text', text: requirePersonaSection('dm').DM_TURN_FORMAT_REMINDER }]
    : userContent;
  messages.push({ role: 'user', content: turnUserContent });
}

module.exports = {
  get DM_TURN_FORMAT_REMINDER() { return requirePersonaSection('dm').DM_TURN_FORMAT_REMINDER; },
  createAssistantContextRenderer,
  turnFormatRules,
  renderTurnHistory,
  appendTurnUser,
};

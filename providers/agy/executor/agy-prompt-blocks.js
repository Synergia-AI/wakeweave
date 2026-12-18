// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');

/*
 * agy-prompt-blocks.js —— 送给 agy 的几类文字块怎么拼（从 agy-main-executor.js 拆出，行为不变）
 *
 *   systemPromptAppendPlain / systemPromptAppendWithTools：开窗时追加在人设后面的那一段（窗口指纹就按它算）；
 *   memoryTextForHandoff / slowBlocks：交接包里的记忆卡原文和慢变块；
 *   dynamicBlocks：每一轮附在原话前面的动态块（现在、状态卡、手表、可用通信、Hub 召回……）；
 *   heartbeatReminder / groupReminder：心跳拍、群聊批的当轮提醒。
 * 输入都是 ask() 交来的 input 和调用方算好的少量参数（工具清单相关的判断在 agy-tool-catalog.js）。纯函数，没有状态。
 */

const { groupTimeAnchor, groupModeSystemRules } = require('../../../core/turn/group-prompt-text.js');
const {
  AGY_CAPABILITY_RULE,
  AGY_MEMORY_GUIDE,
  agyToolCapabilityRule,
  stripToolSentences,
  stripSentencesMentioning,
} = require('../tools/agy-rule-text.js');
const { statusRulesBlock } = require('../../../memory/cards/status/status-card.js');

/** 工具没接上（v2）时追加给 agy 的：私聊格式规则删掉提到工具的句子 + 这条线的能力边界 + 怎么读记忆卡。 */
// 新版状态卡每轮只带事实，「状态卡怎么用」那几行在开窗时追加一次（旧版是空串）。
function systemPromptAppendPlain(input, { packaging } = {}) {
  const toolNames = (input.activeTools || []).map((t) => t?.definition?.function?.name).filter(Boolean);
  const rules = stripToolSentences(input.dmFormatRule || '', toolNames) + AGY_CAPABILITY_RULE + AGY_MEMORY_GUIDE
    + statusRulesBlock({ packaging, withLookup: false });
  // 人设正文一个字不改，放最前面；规则跟在后面，顺序和 API 那边 persona + 规则 一致。
  return { text: String(input.persona || '') + rules, rulesText: rules };
}

/**
 * W工具接上时追加给 agy 的。调用方先把这一轮的工具登记进清单，再给出：stableToolRules（私聊那一版桥接工具规则）、
 * unavailable（这条线上没有的工具名）、serverName、清单里有没有 read_file（hasEngineReadFile）、举例用的工具名（exampleTool）。
 */
function systemPromptAppendWithTools(input, { stableToolRules, unavailable, serverName, hasEngineReadFile, exampleTool, packaging }) {
  const toolRules = stripSentencesMentioning(stableToolRules, unavailable);
  const formatRule = stripSentencesMentioning(input.dmFormatRule || '', unavailable);
  // 「怎么用记忆」带回来（API 那边它是 memoryBlock 的开头，紧跟在私聊格式规则后面）；没有卡时它本来就是空的
  const manual = stripSentencesMentioning(String(input.memoryManual || ''), unavailable);
  const capability = agyToolCapabilityRule(serverName, {
    hasEngineReadFile,
    exampleTool,
  });
  const rules = toolRules + formatRule + manual + capability + stripSentencesMentioning(statusRulesBlock({ packaging }), unavailable);
  // 人设一个字不改放最前；之后的顺序同 API：persona + 桥接工具规则 + 私聊格式 + 怎么用记忆，最后是这条线的能力边界
  return { text: String(input.persona || '') + rules, rulesText: rules };
}

function memoryTextForHandoff(input) {
  // API 那边的 memoryBlock = 怎么用记忆（满是工具名）+ 卡 + 快照外摘要 + 还欠着。
  // 交接只取「卡」这一段的原文；怎么读卡换成上面那段不带工具名的；快照外摘要、还欠着当慢变块另给。
  let core = String(input.memoryBlock || '');
  const manual = String(input.memoryManual || '');
  if (manual && core.startsWith(manual)) core = core.slice(manual.length);
  const suffix = String(input.uncoveredSummaryBlock || '') + String(input.followupBlock || '');
  if (suffix && core.endsWith(suffix)) core = core.slice(0, core.length - suffix.length);
  return core.trim();
}

function slowBlocks(input) {
  return {
    快照外摘要: String(input.uncoveredSummaryBlock || '').trim(),
    [requirePersonaSection('agy').followupBlockLabel ?? '待办事项']: String(input.followupBlock || '').trim(),
  };
}

/** 每一轮的动态块。allowed：这一轮真正给了的工具（名字 → 工具；工具没接上时为 null）；now：取时钟。 */
function dynamicBlocks(input, { now, allowed }) {
  // W工具接上且这一轮真的给了相应工具时，可用通信、Hub 召回和 API 那边一字不差；否则照 v2 去掉那半句。
  let communication = '';
  if (allowed && allowed.has('send_to_chat') && input.communication && input.communication.tail) {
    try { communication = JSON.stringify(input.communication.tail); } catch (_) { communication = ''; }
  } else if (input.communication && input.communication.tail) {
    try {
      // eslint-disable-next-line no-unused-vars
      const { note, experienceSourceIds, ...tail } = input.communication.tail;
      communication = `（这里只是现状给你看；这条线上发不了消息、定不了闹钟）\n${JSON.stringify(tail)}`;
    } catch (_) { communication = ''; }
  }
  return {
    现在: groupTimeAnchor(now()),
    状态卡: String(input.statusBlock || '').trim(),
    手表: String(input.watchBlock || '').trim(),
    [requirePersonaSection('agy').careBlockLabel ?? '照护资料']: String(input.careSystemBlock || '').trim(),
    可用通信: communication,
    ...slowBlocks(input),
    // 召回块末尾那句「想深挖可用 hub_search…」只删那半句，召回的记忆正文不动
    'Hub 召回': allowed && allowed.has('hub_search') && allowed.has('hub_get')
      ? String(input.recalledBlock || '').trim()
      : String(input.recalledBlock || '').replace(/；想深挖[^）\n]*）/u, '）').trim(),
  };
}

/**
 * 心跳拍的当轮提醒：【自主工具】规则 +【自主心跳输出合同】（含当轮 sourceIds、连发/闹钟说明，就是 ask() 里那两段）
 * + 工具名对照。工具清单里登记的可选值说明（_toolValueNote）由调用方另接。
 */
function heartbeatReminder(input, toolNameNote) {
  const names = requirePersonaSection('names');
  const head = `〔桥：这是你自己的心跳醒来的那一拍，不是 ${names.owner} 在说话。这一拍按心跳的规矩做事，最后只交一份 JSON 账（格式见下面的合同）；`
    + requirePersonaSection('agy').AFTER_HEARTBEAT_PRIVATE_NOTE;
  return [head, String(input.bridgeToolRules || '').trim(), String(input.dmFormatRule || '').trim(),
    toolNameNote]
    .filter(Boolean).join('\n\n');
}

/**
 * 群聊批的当轮提醒：一句「这一轮是群聊批」+ 群版工具规则（ask() 里群聊那版 bridgeToolRules）
 * + 群规则（ask() 里的 groupModeRules；末尾的时间锚「现在」动态块已经有了，去掉）+ 工具名对照。
 * 规则文字一个字不删，名字差别靠对照说明。_toolValueNote 由调用方另接。
 */
function groupReminder(input, toolNameNote) {
  const names = requirePersonaSection('names');
  const head = `〔桥：这一轮是 Telegram 群聊的一批消息，不是 ${names.owner} 的私聊。这一批按下面的群规则回，直接写群回复正文`
    + '（格式见群规则，最后那一行也写着）；'
    + requirePersonaSection('agy').AFTER_HEARTBEAT_PRIVATE_NOTE;
  let rules = String(input.groupModeRules || '');
  const GROUP_MODE_SYSTEM_RULES = groupModeSystemRules();
  // 群规则 = GROUP_MODE_SYSTEM_RULES + '\n' + 时间锚；时间锚和「现在」动态块是同一个函数算的，不重复送
  if (GROUP_MODE_SYSTEM_RULES && rules.startsWith(GROUP_MODE_SYSTEM_RULES)) rules = GROUP_MODE_SYSTEM_RULES;
  return [head, String(input.bridgeToolRules || '').trim(), rules.trim(),
    toolNameNote]
    .filter(Boolean).join('\n\n');
}

module.exports = {
  systemPromptAppendPlain,
  systemPromptAppendWithTools,
  memoryTextForHandoff,
  slowBlocks,
  dynamicBlocks,
  heartbeatReminder,
  groupReminder,
};

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const names = require('./names.js');

function groupUserLabel(chatTitle) {
  const title = String(chatTitle || '').replace(/[\r\n⟦⟧]/gu, ' ').trim().slice(0, 80);
  return `⟦以下是 Telegram 群${title ? `「${title}」` : '聊'}的一批消息。每条都标明发言人，标记（本人）的是 ${names.owner}。⟧`;
}

const AGY_CAPABILITY_RULE = '\n\n【本渠道的工具边界】\n'
  + '可用渠道自带的网页搜索。文件读取仅限空工作目录。'
  + '当前渠道没有引擎的记忆、日记、消息、提醒和绘图工具。需要这些能力时，说明当前渠道的限制。\n'
  + '桥会先提供辅助资料，最后送达本轮消息。独立资料段只回复「收到」。';

function agyToolCapabilityRule(serverName, { hasEngineReadFile = false, exampleTool = null } = {}) {
  const prefix = `mcp_${serverName}_`;
  return '\n\n【本渠道的工具边界】\n'
    + `引擎工具的名称以 ${prefix} 开头`
    + (exampleTool ? `，例如 ${exampleTool} 对应 ${prefix}${exampleTool}` : '') + '。以本轮的工具列表为准。'
    + '工具的结果和错误请照实报告。使用渠道自带的 search_web 搜索。'
    + (hasEngineReadFile ? `读授权文件请用 ${prefix}read_file。` : '本渠道的读取范围是空工作目录。')
    + '独立资料段只回复「收到」。本人的消息在资料之后。';
}

module.exports = Object.freeze({
  followupBlockLabel: '待办事项',
  careBlockLabel: '照护资料',
  AGY_CAPABILITY_RULE,
  agyToolCapabilityRule,
  handoffSegmentOrigin: (i, total) => `〔开窗交接·第 ${i}/${total} 段 · 桥自动生成。交接共 ${total} 段，`,
  PREFACE_SEGMENT_ORIGIN: '这是桥附上的资料，只回「收到」。本轮用户消息将在后面送达。',
  abandonedDmDraft: (at, catchUp) => `〔${at} 的上一份草稿未采用，送达的是 API 的回复。`
    + (catchUp.roundCount ? '以下附上该轮记录，可从它继续。' : '当前没有该轮补充记录。')
    + `〕${catchUp.text ? `\n\n${catchUp.text}` : ''}`,
  sessionHandoffApproval: identity => `（桥系统消息）${identity.owner} 已确认切换会话。`,

  AFTER_HEARTBEAT_PRIVATE_NOTE: '下一轮私聊按私聊格式回应。〕',
  HANDOFF_CONTINUITY_NOTE: '以下是已有的记忆卡和近期发言，供接续上下文使用。',
  HEARTBEAT_USER_LABEL: '⟦以下是桥提供的本次心跳输入⟧',
  DM_AFTER_HEARTBEAT_NOTE: '〔上一轮是心跳 JSON。本轮回到私聊格式。〕',
  DM_AFTER_GROUP_NOTE: '〔上一轮是群聊回复。本轮回到私聊格式。〕',
  groupUserLabel,
  AGY_MEMORY_GUIDE: '\n\n【记忆卡说明】\n月卡、周卡、日卡和分段摘要覆盖不同时间范围。'
    + '简要版只记录选入的内容。事件卡编号形如 [EVT-…]，此处无法展开。'
    + '请留意仍未解决的事项。同名卡有更新时使用最新一份。',
  BRIDGE_BEGIN: '⟦桥资料·开始⟧ 以下资料由桥自动附上，可在相关时参考。',
  DEFAULT_USER_LABEL: `⟦以下是 ${names.owner} 本轮的原始消息⟧`,
});

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/*
 * agy-rule-text.js —— 桥自己写给 agy 的规则文字、标签、提醒句，以及按工具名删句子（从 agy-main-executor.js 拆出，行为不变）
 *
 * 这里的文字改了，窗口指纹就会变（追加给 agy 的那几段），所以单独放：改措辞只动这一个文件。
 * 纯函数和常量，没有状态。人设、记忆卡正文一个字不碰。
 */

const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');
const { HEARTBEAT_USER_LABEL, DM_AFTER_HEARTBEAT_NOTE, DM_AFTER_GROUP_NOTE, groupUserLabel, AGY_MEMORY_GUIDE,
  AGY_CAPABILITY_RULE, agyToolCapabilityRule } = requirePersonaSection('agy');

// 引擎现有的全部工具名（agent-tools / hub-memory / heartbeat-tools / drawing-port 等）。
// agy 会话 v1 一个都用不了；追加给它的规则文字、每轮提示里出现这些名字的句子一律删掉。
const ENGINE_TOOL_NAMES = Object.freeze([
  'write_diary', 'read_file', 'hub_remember', 'hub_search', 'hub_get', 'hub_watch',
  'lookup_verified_memory', 'recall_event', 'search_memory', 'write_file', 'run_command',
  'web_fetch', 'web_search', 'lookup_tool_result', 'draw_image', 'send_to_chat',
  'request_heartbeat_delivery', 'remind_me', 'cancel_reminder', 'record_heartbeat_experience',
  'list_artifacts', 'search_code', 'move_to_trash',
]);
const TOOL_PHRASE_RE = /调用[^。；！？\n]{0,8}工具|工具调用|可以?调用|可实际调用|用工具/;

/**
 * 删掉提到引擎工具名或「调用工具」说法的句子。句子按 。；！？和换行切；删掉一句时保留它末尾的闭括号，
 * 免得括号不配对。只用在桥自己写的规则文字上，人设、记忆卡正文一个字不碰。
 */
function stripToolSentences(text, toolNames = ENGINE_TOOL_NAMES) {
  const value = String(text || '');
  if (!value) return value;
  const names = [...new Set([...ENGINE_TOOL_NAMES, ...(toolNames || [])].filter(Boolean).map(String))];
  const pieces = value.split(/(?<=[。；！？\n])/u);
  return pieces.map((piece) => {
    const hit = names.some((name) => piece.includes(name)) || TOOL_PHRASE_RE.test(piece);
    if (!hit) return piece;
    const closers = /[）〕】」』)]+\s*$/u.exec(piece);
    return closers ? closers[0] : (piece.endsWith('\n') ? '\n' : '');
  }).join('');
}

/**
 * W只删提到「这条线上没有的工具」的句子（不碰「可以调用」之类的说法，因为工具接上了，那是实话）。
 * 切句和闭括号保留规则同 stripToolSentences。
 */
function stripSentencesMentioning(text, names) {
  const value = String(text || '');
  const list = [...new Set((names || []).filter(Boolean).map(String))];
  if (!value || !list.length) return value;
  const pieces = value.split(/(?<=[。；！？\n])/u);
  return pieces.map((piece) => {
    // 名字按「整词」比：前后不能紧贴字母数字下划线，免得 web_search 误伤 mcp_x_web_search 之类
    const hit = list.some((name) => new RegExp(`(?<![A-Za-z0-9_])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`, 'u').test(piece));
    if (!hit) return piece;
    const closers = /[）〕】」』)]+\s*$/u.exec(piece);
    return closers ? closers[0] : (piece.endsWith('\n') ? '\n' : '');
  }).join('');
}

/** 文本里还剩哪些工具名（测试和自检用）。 */
function findToolMentions(text, toolNames = ENGINE_TOOL_NAMES) {
  const value = String(text || '');
  const names = [...new Set([...ENGINE_TOOL_NAMES, ...(toolNames || [])].filter(Boolean).map(String))];
  const found = names.filter((name) => value.includes(name));
  if (TOOL_PHRASE_RE.test(value)) found.push('「调用工具」说法');
  return found;
}

module.exports = {
  ENGINE_TOOL_NAMES,
  TOOL_PHRASE_RE,
  AGY_CAPABILITY_RULE,
  AGY_MEMORY_GUIDE,
  agyToolCapabilityRule,
  stripToolSentences,
  stripSentencesMentioning,
  findToolMentions,
  HEARTBEAT_USER_LABEL,
  DM_AFTER_HEARTBEAT_NOTE,
  DM_AFTER_GROUP_NOTE,
  groupUserLabel,
};

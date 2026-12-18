// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const names = require('./names.js');

const moveToTrashOwnerHint = (names) => `如需处理，请告知用户。`;
const commandNeedsTerminalHint = (names) => `桥内无法执行此操作。如需继续，请用户在终端处理。`;
const readConfigOwnerHint = (names) => `请用户提供所需的配置项。`;

module.exports = Object.freeze({
  moveToTrashOwnerHint,
  commandNeedsTerminalHint,
  readConfigOwnerHint,
  LOCAL_TOOL_DENIED_ACTIONS: '删除请使用 move_to_trash。若需要当前不可用的系统操作，请说明工具限制。',
  localToolUsage: defaultCwd => `查看附件时使用提供的路径。run_command 的默认工作目录为 ${defaultCwd}。先查 lookup_tool_result 获取已有结果，避免重复执行。实际结果与错误请照实报告。`,
  OWNER_GROUP_TOOL_RULE: '这一批有管理员消息（owner: true），可在群里执行管理员的请求。其他发言按群聊格式回应。\n',
  BRIDGE_TOOLS_GUIDE: '可用工具包括 write_diary（写日记）、read_file（读授权文件）、hub_remember / hub_search / hub_get（读写记忆）与 lookup_verified_memory（按日期取核验记录）。'
    + '\n按日期查询日记录时填当天，查询周记录时填那一周的周一。只在工具有结果时引用。'
    + '需要保存时实际调用 write_diary，返回成功路径或错误。更新同名同日日记可先用 read_file 读原文，再合并保存或另用标题。',

  DM_REPLY_RULE: `在私聊里直接回应 ${names.owner} 当前的话。`,
  DM_LONG_REPLY_END: '长回复写完整后，最后一行写 ♡ 作为结束标记。短回复可省略。',
  PRIVATE_ROUND_LABEL: `〔本轮来自 ${names.owner} 的私聊〕`,
  DM_TURN_FORMAT_REMINDER: '\n\n〔本轮格式提示：用自然文字回应，按内容需要分段。'
    + '需要附记时另起一段，标题用【运行日志】。长回复末尾单独一行写 ♡。需要更新心跳时请调用工具。〕',
  BRIDGE_TEST_GREETING: `你好，${names.agent}。`,
});

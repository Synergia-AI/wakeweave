// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const names = require('./names.js');

module.exports = Object.freeze({
  TEST_REPLY_HEADER: `--- ${names.agent} ---\n`,
  TERMINAL_THINKING: `  （${names.agent} 正在整理回复……）`,
  TERMINAL_OWNER_FALLBACK: names.owner,
  TERMINAL_TELEGRAM_THINKING: `  （${names.agent} 正通过 Telegram 回复……）`,
  terminalChunk: text => `${names.agent}：${text}\n`,
  terminalFinal: text => `${names.agent}：${text}\n`,
  TERMINAL_CONNECTING: '正在连接引擎。可按 Ctrl+C 或 Ctrl+D 退出终端。',
  terminalConnectFailed: (names, socketPath, error) => `无法连接 ${names.agent} 的引擎（${socketPath}）：${error}`,
  TERMINAL_CIRCUIT_WARNING: '断路器已触发，当前消息可能暂时无法回复。',
  TERMINAL_GOODBYE: '\n已断开终端连接。会话记录仍可供之后继续。',
  terminalModelSource: modelSource => `模型来源：${modelSource === 'state' ? '手动选择' : '默认配置'}`,
  TERMINAL_HELP_HEADING: '终端命令（仅在本地处理）：',
  acpEmptyReply: stopReason => `后端没有返回文字（stopReason=${stopReason}）。`,
  terminalStartFailed: error => `终端启动失败：${error}`,
});

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const names = require('./names.js');

module.exports = function telegramUi(locale) {
  const english = locale === 'en';
  return Object.freeze({
    OWNER_ONLY_BUTTON: '只有管理员可以使用此按钮。',
    CONTEXT_METER_TITLE: '上下文用量',
    BACKEND_MODEL_SELECTED: '（手动选择）',
    BRIDGE_PAUSE_USAGE: '用法：/bridge_pause <桥名> <原因>',
    BRIDGE_RESUME_USAGE: '用法：/bridge_resume <桥名>',
    CURRENT_CHANNEL_TITLE: '当前渠道',
    HANDOFF_DIARY_PROGRESS: '正在生成交接记录。生成后会先展示记录，再切换会话。',
    handoffDiary: diaryText => `交接记录：\n\n${diaryText}`,
    GROUP_GATE_OWNER_ONLY: english ? 'Only the configured owner can change this setting.' : '仅配置的主人可以修改此设置。',
    GROUP_GATE_QUIET: english
      ? 'Quiet mode is on. To wake the bot, address it by name (for example, agent), @mention it, or reply to one of its messages.'
      : '已启用安静模式。点名（例如 agent）、@ 机器人或回复它的消息可以唤醒它。',
    GROUP_GATE_ALL: english ? 'The bot now receives all messages in this group.' : '已启用本群的全部消息接收。',
    GROUP_GATE_ONLINE: english ? `${names.agent} is now online in this group.` : `${names.agent} 已在本群上线。`,
    GROUP_GATE_OFFLINE: english ? `${names.agent} is now offline in this group.` : `${names.agent} 已在本群下线。`,
    GROUP_ONLINE_DESCRIPTION: '在当前群启用回复',
    GROUP_OFFLINE_DESCRIPTION: '在当前群停用回复',
    STATUS_COMMAND_DESCRIPTION: '查看状态记录及其消息来源',
    BRIDGE_PAUSE_DESCRIPTION: '暂停指定桥生成回复，保留接收。用法：/bridge_pause <桥名> <原因>',
    OWNER_PRIVATE_RECIPIENT: `${names.owner} 的私聊`,
    heartbeatExperienceNotice: (names, where, body) => `${names.agent} 更新了心跳记录 · ${where}\n<blockquote expandable>${body}</blockquote>`,
    STATUS_LEDGER_TITLE: '状态记录（时间见各条目）',
    API_MODEL_SWITCH_HINT: '当前通过 API 回复。可通过模型菜单切换模型，或通过后端菜单切换到 CLI。',
    NO_AGY_MODEL_SWITCH_HINT: '当前桥未启用 CLI。可在模型菜单中切换 API 模型。',
    API_MODEL_MENU_PROMPT: '请打开模型选择菜单。',
    CLI_SWITCH_PROGRESS: '主回复后端已选择 CLI。正在后台准备会话，准备期间继续用 API。可通过后端菜单查看进度。',
    EXPIRED_MODEL_MENU: '菜单已过期，请重新打开模型选择菜单。',
    apiModelMenuText: text => `${text}\n\n请选择渠道，也可在模型命令后填写渠道名。`,
    SESSION_DIAGNOSTIC_UNSUPPORTED: '当前是历史诊断后端，不支持切换会话。',
    sessionDiaryFailed: error => `交接失败，已停止切换并保留历史。错误：${error}`,
    SESSION_AGY_ARCHIVE: '原 CLI 会话已归档。',
    SESSION_HISTORY_BACKUP: '原会话历史已备份。',
    DELIVERY_REVIEW_HELP: '通过投递复核命令查看清单、原稿和分片。弃用或重发时请提供编号和版本。'
      + '重发只处理指定的分片号，例如 2,3。状态为 unknown 的分片可能已送达，请先核对。',
  });
};

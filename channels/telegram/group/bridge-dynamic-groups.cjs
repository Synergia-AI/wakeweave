// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
const { agentCommand } = require('../../../core/contracts/runtime-identity.cjs');
const { redactTelegramId, redactTelegramTitle } = require('../../../core/contracts/telegram-log-redact.cjs');

const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');
const fs = require('node:fs');
const { writeAtomic } = require('../../../core/durable/durable-inbox.js');
const { parseAgentGateCommand } = require('../transport/telegram-command-contract.js');

function createGroupRegistry(DYNAMIC_GROUPS_FILE, allowedGroups) {
  // 用户可在群里用命令动态开关授权。开启时写独立状态文件，即刻生效，无需改静态白名单、提交配置或重启。命令只接受已授权的用户身份。
  let dynamicGroupsCorruptSnapshot = null;

  function readDynamicGroups() {
    try {
      const parsed = JSON.parse(fs.readFileSync(DYNAMIC_GROUPS_FILE, 'utf8'));
      if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error('动态群状态必须是 JSON object');
      dynamicGroupsCorruptSnapshot = null;
      return parsed;
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      if (!dynamicGroupsCorruptSnapshot) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const corruptPath = `${DYNAMIC_GROUPS_FILE}.corrupt-${stamp}`;
        try {
          fs.copyFileSync(DYNAMIC_GROUPS_FILE, corruptPath);
          fs.chmodSync(corruptPath, 0o600);
          dynamicGroupsCorruptSnapshot = corruptPath;
        } catch (_) {
          dynamicGroupsCorruptSnapshot = '（快照失败）';
        }
      }
      throw new Error(`动态群状态损坏，已 fail-closed（快照 ${dynamicGroupsCorruptSnapshot}）：${diagnosticError(error)}`);
    }
  }

  function writeDynamicGroups(groups) {
    writeAtomic(DYNAMIC_GROUPS_FILE, JSON.stringify(groups, null, 2));
  }
  function groupTitleFor(chatId, batch) {
    return batch?.at?.(-1)?.chatTitle || allowedGroups.get(String(chatId))?.title
      || readDynamicGroups()[String(chatId)]?.title || '群里';
  }
  return { readDynamicGroups, writeDynamicGroups, groupTitleFor };
}
function createGroupGateCommand({ PRIVATE_USERS, ALLOWED_GROUPS, readDynamicGroups, writeDynamicGroups, sendMessage }) {
  // 返回 true = 这条消息是开关门指令，已处理完毕，不再进入常规路由
  // 全局接收将群消息全部送入批处理。安静模式由下游按定向唤醒规则处理。
  async function handleGateCommand(msg, rawText, chatId, fromId, isGroup) {
    const action = parseAgentGateCommand(rawText);
    if (!action || !isGroup) return false;
    const chatTitle = (msg.chat && msg.chat.title) || chatId;

    if (!PRIVATE_USERS.has(fromId)) {
      console.log(`[gate] 非授权用户尝试 /${agentCommand(action)} chat=${redactTelegramId(chatId)} from=${redactTelegramId(fromId)}`);
      // 用户要能从尚未授权的群开门，因此命令识别先于白名单检查。对未授权群里的其他发送者只记日志，避免回复暴露机器人的存在。
      if (ALLOWED_GROUPS.has(chatId) || readDynamicGroups()[chatId]) {
        await sendMessage(chatId, requirePersonaSection('ui').GROUP_GATE_OWNER_ONLY, msg.message_id).catch(() => {});
      }
      return true;
    }

    const groups = readDynamicGroups();
    if (action === 'on' || action === 'all' || action === 'quiet') {
      groups[chatId] = {
        title: chatTitle,
        enabled: true,
        enabledAt: groups[chatId]?.enabledAt || new Date().toISOString(),
        // 新授权的群默认允许连续三次 bot 唤醒。
        maxConsecutiveBotMessages: groups[chatId]?.maxConsecutiveBotMessages || 3,
        quietMode: action === 'quiet' ? true : action === 'all' ? false : (groups[chatId]?.quietMode || false),
      };
      writeDynamicGroups(groups);
      const modeText = groups[chatId].quietMode
        ? requirePersonaSection('ui').GROUP_GATE_QUIET
        : action === 'all'
          ? requirePersonaSection('ui').GROUP_GATE_ALL
          : requirePersonaSection('ui').GROUP_GATE_ONLINE;
      console.log(`[gate] ${action} chat=${redactTelegramId(chatId)}（${redactTelegramTitle(chatTitle)}） quietMode=${groups[chatId].quietMode}`);
      await sendMessage(chatId, modeText, msg.message_id).catch(() => {});
    } else {
      groups[chatId] = { ...groups[chatId], title: chatTitle, enabled: false };
      writeDynamicGroups(groups);
      console.log(`[gate] 关门 chat=${redactTelegramId(chatId)}（${redactTelegramTitle(chatTitle)}）`);
      await sendMessage(chatId, requirePersonaSection('ui').GROUP_GATE_OFFLINE, msg.message_id).catch(() => {});
    }
    return true;
  }
  return handleGateCommand;
}
module.exports = { createGroupRegistry, createGroupGateCommand };

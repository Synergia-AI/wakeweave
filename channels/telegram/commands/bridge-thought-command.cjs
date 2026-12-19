// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/*
 * bridge-thought-command.cjs —— 用户私聊命令 /<prefix>_thought：
 * 查看与切换 AGY 思考链推到私聊的三路开关（dm / heartbeat / group）。
 */

const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
const { agentCommand, agentCommandPattern } = require('../../../core/contracts/runtime-identity.cjs');

const LANE_ALIASES = Object.freeze({
  dm: 'dm',
  private: 'dm',
  私聊: 'dm',
  heartbeat: 'heartbeat',
  hb: 'heartbeat',
  心跳: 'heartbeat',
  group: 'group',
  grp: 'group',
  群聊: 'group',
  群: 'group',
});

const STATE_ALIASES = Object.freeze({
  on: true,
  true: true,
  '1': true,
  开: true,
  开启: true,
  off: false,
  false: false,
  '0': false,
  关: false,
  关闭: false,
});

function formatThoughtStatus(cfg) {
  const cmd = `/${agentCommand('thought')}`;
  const mark = (v) => (v ? '开' : '关');
  return [
    'AGY 思考链推到私聊：',
    `私聊：${mark(cfg?.dm)}`,
    `心跳：${mark(cfg?.heartbeat)}`,
    `群聊：${mark(cfg?.group)}`,
    '',
    `用法：${cmd} dm|heartbeat|group on|off，或 ${cmd} on|off`,
  ].join('\n');
}

function parseThoughtPatch(rawArg) {
  const tokens = String(rawArg || '').trim().split(/\s+/).filter(Boolean);
  if (!tokens.length || tokens[0].toLowerCase() === 'status') return { mode: 'status' };
  if (tokens.length === 1) {
    const val = STATE_ALIASES[tokens[0].toLowerCase()];
    if (typeof val === 'boolean') return { mode: 'set', patch: { dm: val, heartbeat: val, group: val } };
    return { mode: 'usage' };
  }
  if (tokens.length === 2) {
    const lane = LANE_ALIASES[tokens[0].toLowerCase()] || LANE_ALIASES[tokens[0]];
    const val = STATE_ALIASES[tokens[1].toLowerCase()] ?? STATE_ALIASES[tokens[1]];
    if (lane && typeof val === 'boolean') return { mode: 'set', patch: { [lane]: val } };
  }
  return { mode: 'usage' };
}

function createThoughtCommand({ privateUsers: PRIVATE_USERS, getEngine, buildEngineRequestContext, sendMessage }) {
  return async function handleThoughtCommand(rawText, chatId, fromId, isPrivate) {
    if (!isPrivate || !PRIVATE_USERS.has(fromId)) return false;
    const match = String(rawText || '').trim().match(agentCommandPattern(String.raw`thought(?:@\w+)?(?:\s+([\s\S]+))?$`));
    if (!match) return false;
    const parsed = parseThoughtPatch(match[1] || '');
    const requestContext = buildEngineRequestContext({ isGroup: false, chatId, senderId: fromId });
    const engine = getEngine();
    try {
      if (parsed.mode === 'status') {
        if (typeof engine.getThoughtDelivery !== 'function') throw new Error('当前引擎不支持思考推送开关');
        const cfg = await engine.getThoughtDelivery(requestContext);
        await sendMessage(chatId, formatThoughtStatus(cfg));
        return true;
      }
      if (parsed.mode === 'set') {
        if (typeof engine.setThoughtDelivery !== 'function') throw new Error('当前引擎不支持思考推送开关');
        const cfg = await engine.setThoughtDelivery(parsed.patch, requestContext);
        await sendMessage(chatId, `已更新思考推送开关。\n${formatThoughtStatus(cfg)}`);
        return true;
      }
      const cmd = `/${agentCommand('thought')}`;
      await sendMessage(chatId, `参数没认出来。\n用法：${cmd} status｜${cmd} dm|heartbeat|group on|off｜${cmd} on|off`);
      return true;
    } catch (error) {
      await sendMessage(chatId, `思考推送开关操作失败：${diagnosticError(error)}`);
      return true;
    }
  };
}

module.exports = { formatThoughtStatus, parseThoughtPatch, createThoughtCommand };

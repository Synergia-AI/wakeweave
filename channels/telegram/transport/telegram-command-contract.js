// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { agentCommand, agentCommandPattern } = require('../../../core/contracts/runtime-identity.cjs');

const { installedDeployProfile } = require('../../../core/contracts/deploy-profile.js');
const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');

const AGENT_COMMAND_SCOPES = Object.freeze([
  Object.freeze({
    scope: Object.freeze({ type: 'default' }),
    commands: Object.freeze([
      Object.freeze({ command: agentCommand('on'), description: requirePersonaSection('ui').GROUP_ONLINE_DESCRIPTION }),
      Object.freeze({ command: agentCommand('off'), description: requirePersonaSection('ui').GROUP_OFFLINE_DESCRIPTION }),
      Object.freeze({ command: agentCommand('all'), description: '当前群全局接收' }),
      Object.freeze({ command: agentCommand('quiet'), description: '当前群仅点名响应' }),
      Object.freeze({ command: agentCommand('new'), description: '换新会话（先写交接日记）' }),
      Object.freeze({ command: agentCommand('rewind'), description: '撤回上一轮回答，重新想一次' }),
      Object.freeze({ command: agentCommand('ctx'), description: '查看当前上下文水位' }),
      Object.freeze({ command: agentCommand('status'), description: '查看桥/渠道连接状态' }),
    ]),
  }),
  Object.freeze({
    scope: Object.freeze({ type: 'all_group_chats' }),
    commands: Object.freeze([
      Object.freeze({ command: agentCommand('on'), description: requirePersonaSection('ui').GROUP_ONLINE_DESCRIPTION }),
      Object.freeze({ command: agentCommand('off'), description: requirePersonaSection('ui').GROUP_OFFLINE_DESCRIPTION }),
      Object.freeze({ command: agentCommand('all'), description: '当前群全局接收' }),
      Object.freeze({ command: agentCommand('quiet'), description: '当前群仅点名响应' }),
    ]),
  }),
  // 私聊斜杠菜单列出用户专用的会话、模型和停机控制命令，并附简短说明以便发现。
  // 群聊开关门四件套（on/off/all/quiet）是群聊专属，不出现在这里。
  Object.freeze({
    scope: Object.freeze({ type: 'all_private_chats' }),
    commands: Object.freeze([
      // 状态卡抽查由消息处理器直读，无需送给模型。
      Object.freeze({ command: 'state', description: requirePersonaSection('ui').STATUS_COMMAND_DESCRIPTION }),
      Object.freeze({ command: agentCommand('new'), description: '换新会话（先写交接日记，旧会话完整归档）' }),
      Object.freeze({ command: agentCommand('rewind'), description: '撤回上一轮回答，用同一句话重新想一次' }),
      Object.freeze({ command: agentCommand('ctx'), description: '查看当前对话上下文水位（轮数/token占比/折叠状态）' }),
      Object.freeze({ command: agentCommand('status'), description: '查看桥进程、模型、断路器、渠道连通状态' }),
      Object.freeze({ command: 'model', description: '切 API / CLI、换模型（点按钮）' }),
      Object.freeze({ command: agentCommand('model'), description: '查看/切换主模型渠道（切换前自动探活，不活不换）' }),
      Object.freeze({ command: agentCommand('group_model'), description: '切换群聊分路渠道（off=关闭分路走主链）' }),
      Object.freeze({ command: agentCommand('backend'), description: '看 CLI 的详细状态（切换用 /model）' }),
      // 停机和恢复由用户私聊入口控制多个订阅制桥。
      ...(installedDeployProfile()?.telegram?.downtimeCommands === true ? [
        Object.freeze({ command: 'bridge_pause', description: requirePersonaSection('ui').BRIDGE_PAUSE_DESCRIPTION }),
        Object.freeze({ command: 'bridge_resume', description: '恢复某座桥；停机超 6 小时自动生成补读包并给出编号' }),
        Object.freeze({ command: 'bridge_status', description: '查看已配置的桥的停机状态与控制文件是否一致' }),
      ] : []),
    ]),
  }),
]);

function parseAgentGateCommand(rawText) {
  const match = String(rawText || '').trim().match(agentCommandPattern(String.raw`(on|off|all|quiet)(?:@\w+)?\s*$`));
  return match ? match[1].toLowerCase() : null;
}

function sameCommands(actual, expected) {
  return JSON.stringify((actual || []).map(({ command, description }) => ({ command, description })))
    === JSON.stringify(expected);
}

async function ensureAgentCommandMenu(tg, { log = console.log, config } = {}) {
  // 启动与定期核对共用此入口，读取向导保存的选择，不改文字命令路由。
  if (!config) {
    const file = require('../../../core/config/deploy-root.js').deployPath('config.json');
    config = require('../../../core/config/deployment-json.cjs').readDeploymentJson(file);
  }
  if (config.syncCommandMenu === false) return [];
  const repairedScopes = [];
  for (const spec of AGENT_COMMAND_SCOPES) {
    const current = await tg('getMyCommands', { scope: spec.scope });
    if (sameCommands(current.result, spec.commands)) continue;
    await tg('setMyCommands', { scope: spec.scope, commands: spec.commands });
    const verified = await tg('getMyCommands', { scope: spec.scope });
    if (!sameCommands(verified.result, spec.commands)) {
      throw new Error(`Telegram command scope ${spec.scope.type} 写入后校验不一致`);
    }
    repairedScopes.push(spec.scope.type);
  }
  if (repairedScopes.length) log(`[commands] 已修复 Telegram 命令菜单范围: ${repairedScopes.join(',')}`);
  return repairedScopes;
}

module.exports = {
  AGENT_COMMAND_SCOPES,
  ensureAgentCommandMenu,
  parseAgentGateCommand,
};

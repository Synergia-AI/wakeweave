// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { installedDeployProfile, requireDeploySection } = require('../contracts/deploy-profile.js');
const fs = require('node:fs');
const path = require('node:path');

function readBridgeConfiguration(directory) {
  // ---------- 读配置 ----------
  const env = {};
  let source;
  try {
    source = fs.readFileSync(path.join(directory, '.env'), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw Object.assign(new Error('部署根缺少 .env，请创建文件并填写 BOT_TOKEN 和 WORKDIR。'), { code: 'MISSING_ENV' });
    }
    throw error;
  }
  for (const line of source.split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2];
  }
  // OpenRouter 密钥有单独的配置文件，避免和现有桥配置混用。缺失时不启用该渠道。
  try {
    for (const line of fs.readFileSync(path.join(directory, '.env.openrouter'), 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
      if (m) env[m[1]] = m[2];
    }
  } catch (_) { /* 没有这个文件也不报错——只有 backendMode=openrouter 时才真的需要 */ }
  const config = require('./deployment-json.cjs').readDeploymentJson(path.join(directory, 'config.json'), { requireOwner: true });
  const TOKEN = env.BOT_TOKEN;
  const PRIVATE_USERS = new Set(config.privateUserIds.map(String));
  const ALLOWED_GROUPS = new Map(Object.entries(config.allowedGroups || {}));
  // 进群由静态和动态放行表决定。仅旧部署把静态放行表也用作信任名单。
  const inherited = installedDeployProfile()?.telegram?.trustAllowedGroups === true ? ALLOWED_GROUPS.keys() : [];
  const FAMILY_GROUPS = new Set([...inherited, ...(config.familyGroupIds || []).map(String)]);
  const GROUP_PRESENCE = config.groupPresence && typeof config.groupPresence === 'object' ? config.groupPresence : {};
  function groupPresenceFor(chatId) {
    const configured = GROUP_PRESENCE[String(chatId)];
    if (typeof configured === 'string' && configured.trim()) return configured.trim();
    return FAMILY_GROUPS.has(String(chatId)) ? '只有家里人。' : '不只有家里人，有家外的人和别人家的 bot。';
  }
  const OWNER_WORK_EXCLUDED_GROUPS = new Set([requireDeploySection('telegram').ownerWorkExcludedGroup]);
  const NO_REPLY_GROUPS = new Set((config.noReplyGroupIds || []).map(String));
  const RATE_LIMITED_GROUPS = new Set((config.rateLimitedGroupIds || []).map(String));
  const RATE_LIMIT_STATE_DIR = config.rateLimitStateDir || null;
  const WORKDIR = env.WORKDIR;
  return { env, config, TOKEN, PRIVATE_USERS, ALLOWED_GROUPS, FAMILY_GROUPS, groupPresenceFor, OWNER_WORK_EXCLUDED_GROUPS,
    NO_REPLY_GROUPS, RATE_LIMITED_GROUPS, RATE_LIMIT_STATE_DIR, WORKDIR };
}
module.exports = { readBridgeConfiguration };

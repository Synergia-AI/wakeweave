// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const path = require('node:path');
const { BOT_API_ORIGIN } = require('../../../channels/telegram/transport/bot-api-origin.cjs');
const { readText, writeText, writeJson } = require('./files.cjs');
const { ConsoleError, invalid } = require('./errors.cjs');

function createTelegramPort({ baseUrl = BOT_API_ORIGIN, fetchImpl = fetch } = {}) {
  const base = new URL(baseUrl);
  return {
    async getMe(token) {
      const endpoint = new URL(`/bot${token}/getMe`, base);
      const response = await fetchImpl(endpoint, { redirect: 'error', signal: AbortSignal.timeout(8000) });
      if (!response.ok) return null;
      const { ok, result } = await response.json();
      return ok ? result : null;
    },
  };
}

function checkedOwnerId(ownerId) {
  if (!(typeof ownerId === 'string' || Number.isSafeInteger(ownerId))
      || !/^[1-9]\d*$/u.test(String(ownerId))) throw invalid('ownerId');
  return String(ownerId);
}

function readConfig(file, options) {
  const before = readText(file, null);
  // 初装时由向导首次写入主人编号。
  const config = require('../../../core/config/deployment-json.cjs').parseDeploymentJson(before ?? '{}', options);
  return { before, config };
}

function createTelegramSettings(root) {
  const file = path.join(root, 'config.json');
  return {
    get() {
      const { config } = readConfig(file, { requireOwner: true });
      return { ownerId: String(config.privateUserIds[0]) };
    },
    set({ ownerId }) {
      const id = checkedOwnerId(ownerId);
      const { before, config } = readConfig(file);
      const otherIds = Array.isArray(config.privateUserIds) ? config.privateUserIds.slice(1) : [];
      writeJson(file, { ...config, privateUserIds: [id, ...otherIds.filter(other => String(other) !== id)] },
        { expected: before });
      return { ownerId: id };
    },
  };
}

function createTelegramSetup({ root, telegram }) {
  const envFile = path.join(root, '.env');
  const configFile = path.join(root, 'config.json');
  return async function setTelegram({ botToken, ownerId }) {
    if (typeof botToken !== 'string' || !/^\d+:[a-zA-Z0-9_-]+$/u.test(botToken)) throw invalid('botToken');
    const id = checkedOwnerId(ownerId);

    let bot;
    try {
      bot = await telegram.getMe(botToken);
    } catch {
      throw new ConsoleError('verify_failed', { field: 'botToken' });
    }
    if (!Number.isSafeInteger(bot?.id) || bot.id <= 0 || typeof bot.username !== 'string'
        || !/^[a-zA-Z0-9_]+$/u.test(bot.username)) {
      throw new ConsoleError('verify_failed', { field: 'botToken' });
    }

    // 沿用桥与引擎的两份配置。先解析好现有 JSON，才写入已验证的凭据。
    const { before: configBefore, config } = readConfig(configFile);
    const envBefore = readText(envFile, null);
    const env = envBefore ?? '';
    const assignment = `BOT_TOKEN=${botToken}`;
    const tokenLine = /^[^\S\r\n]*BOT_TOKEN[^\S\r\n]*=[^\r\n]*/gmu;
    const updated = tokenLine.test(env)
      ? env.replace(tokenLine, () => assignment)
      : env + (env && !env.endsWith('\n') ? '\n' : '') + assignment + '\n';
    writeText(envFile, updated, { expected: envBefore });
    writeJson(configFile, { ...config, privateUserIds: [id] }, { expected: configBefore });
    return { bot: { id: bot.id, username: bot.username } };
  };
}

module.exports = { createTelegramPort, createTelegramSettings, createTelegramSetup };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

// 此处通知折叠前核验重试耗尽。通知只供用户知情，发送失败只记日志，同类故障节流，折叠照常。
// 引擎和桥分属两个进程，引擎用同一个机器人凭据直接发送，通知仍出现在用户既有的私聊中。

const fs = require('node:fs');
const path = require('node:path');
const { normalizeTelegramApiBase } = require('./telegram-api-base.cjs');
const { deployRoot } = require('../../../core/config/deploy-root.js');

function readEnvFile(filePath) {
  const env = {};
  try {
    for (const line of fs.readFileSync(filePath, 'utf8').split('\n')) {
      const matched = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
      if (matched) env[matched[1]] = matched[2].trim().replace(/^["']|["']$/g, '');
    }
  } catch { /* 没有这个文件就当没配报警，静默降级 */ }
  return env;
}

function createOwnerAlerter({
  rootDir = deployRoot(),
  ownerIds = [],
  throttleMs = 30 * 60 * 1000,
  log = () => {},
  fetchImpl = globalThis.fetch,
  clock = () => Date.now(),
} = {}) {
  const env = readEnvFile(path.join(rootDir, '.env'));
  const token = env.BOT_TOKEN || '';
  // 和桥用同一行 TELEGRAM_API_BASE（自架 Bot API 服务器时指向本机）；写错就退回官方，报警不能因此失灵。
  let apiBase;
  try {
    apiBase = normalizeTelegramApiBase(env.TELEGRAM_API_BASE);
  } catch (error) {
    log(`[owner-alert] TELEGRAM_API_BASE 不认，改用官方地址：${diagnosticError(error)}`);
    apiBase = normalizeTelegramApiBase('');
  }
  const target = String((ownerIds || [])[0] || '');
  const lastSentByKey = new Map();

  return async function alertOwner({ key = 'default', text }) {
    const body = String(text || '').trim();
    if (!body) return { sent: false, reason: 'empty' };
    if (!token || !target) {
      log(`[owner-alert] 未配置 BOT_TOKEN 或 owner，告警未发送`);
      return { sent: false, reason: 'unconfigured' };
    }
    const now = clock();
    const last = lastSentByKey.get(key) || 0;
    if (now - last < throttleMs) return { sent: false, reason: 'throttled' };
    lastSentByKey.set(key, now);
    try {
      const response = await fetchImpl(`${apiBase}/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: target, text: body }),
        signal: AbortSignal.timeout(20000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return { sent: true };
    } catch (error) {
      // 报警发不出去也不能影响折叠 —— 这是通知，不是闸门。
      log(`[owner-alert] 发送失败（不影响折叠）：${diagnosticError(error)}`);
      return { sent: false, reason: 'send-failed', error: diagnosticError(error) };
    }
  };
}

module.exports = { createOwnerAlerter, readEnvFile };

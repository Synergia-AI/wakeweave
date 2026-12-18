// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// Allow the official endpoint or a loopback HTTP Bot API server.
// All callers use the same validated environment setting.

const { requireDeploySection } = require('../../../core/contracts/deploy-profile.js');
const OFFICIAL_TELEGRAM_API_BASE = requireDeploySection('endpoints').telegramApi;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function normalizeTelegramApiBase(value) {
  const raw = String(value ?? '').trim() || OFFICIAL_TELEGRAM_API_BASE;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`TELEGRAM_API_BASE 不是合法地址：${raw}`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('TELEGRAM_API_BASE 不能带账号、查询参数或 #');
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error('TELEGRAM_API_BASE 只写到端口，不要带路径');
  }
  const loopback = LOOPBACK_HOSTS.has(parsed.hostname);
  if (parsed.protocol === 'https:' && (parsed.hostname === 'api.telegram.org' || loopback)) {
    return `${parsed.protocol}//${parsed.host}`;
  }
  if (parsed.protocol === 'http:' && loopback) return `${parsed.protocol}//${parsed.host}`;
  throw new Error(`TELEGRAM_API_BASE 只能是官方地址或本机回环地址：${raw}`);
}

module.exports = { OFFICIAL_TELEGRAM_API_BASE, normalizeTelegramApiBase };

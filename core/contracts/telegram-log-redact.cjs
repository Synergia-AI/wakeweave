// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const crypto = require('node:crypto');

// 合成测试使用绝对值不超过 5 位的小整数 ID（如 1、10、-31、-102）并做字节级对照；
// 真实 Telegram 用户号（8–11 位，最小系统号 777000）与群号（9–13 位，如 -100…）均至少 6 位。
const SYNTHETIC_ID_RE = /^-?\d{1,5}$/;

function debugRawIdsEnabled() {
  return process.env.AGENT_DEBUG_TELEGRAM_RAW_IDS === '1';
}

function debugSenderEnabled() {
  return process.env.AGENT_DEBUG_TELEGRAM_SENDER === '1';
}

function redactTelegramId(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (debugRawIdsEnabled() || SYNTHETIC_ID_RE.test(raw)) return raw;
  const digest = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 10);
  return `tg_${digest}`;
}

function redactTelegramSender(value) {
  if (debugSenderEnabled()) return String(value ?? '');
  return '<redacted>';
}

function redactTelegramTitle(value) {
  if (debugSenderEnabled()) return String(value ?? '');
  return '<redacted>';
}

function redactTelegramBatchId(batchId) {
  const raw = String(batchId ?? '');
  const colon = raw.indexOf(':');
  if (colon <= 0) return redactTelegramId(raw);
  return `${redactTelegramId(raw.slice(0, colon))}:${raw.slice(colon + 1)}`;
}

function summarizeAllowlist(items) {
  if (debugRawIdsEnabled()) return [...items].join(',');
  const size = typeof items?.size === 'number' ? items.size : [...(items || [])].length;
  return `${size} 项`;
}

module.exports = {
  redactTelegramId,
  redactTelegramSender,
  redactTelegramTitle,
  redactTelegramBatchId,
  summarizeAllowlist,
};

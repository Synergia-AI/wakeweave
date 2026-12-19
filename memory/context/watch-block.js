// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// 用户穿戴数据块只用于私聊、心跳和获准的内部群。
// 收件端负责访问判断，本模块只提供会话范围标记，未授权群拿到空串。
// 取不到就不放，跟状态卡一样，手表任何问题都不影响对话。
// 用 node:http 直连本机，不走全局 fetch：全局 fetch 是模型请求的通道（换站账、探针都在数它）。
const { requireDeploySection } = require('../../core/contracts/deploy-profile.js');
const http = require('node:http');
const https = require('node:https');

const WATCH_URL = process.env.HEALTH_INBOX_URL || requireDeploySection('endpoints').watchInbox;
const WATCH_TIMEOUT_MS = 800;
const MAX_WATCH_BODY_BYTES = 64 * 1024;

function isPlaceholderUrl(raw) {
  if (!raw) return true;
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    return host === 'invalid' || host.endsWith('.invalid');
  } catch (_) {
    return true;
  }
}

function watchChatFor(context, ownerIds, autonomous = false) {
  if (autonomous) return 'heartbeat';
  if (context?.trustZone === 'terminal') return 'dm';
  if (context?.trustZone === 'dm') {
    return context.senderId && ownerIds?.has(String(context.senderId)) && !context.senderIsBot ? 'dm' : '';
  }
  if (context?.isGroup && context.chatId) return String(context.chatId);
  return '';
}

function httpGetText(url, timeoutMs = WATCH_TIMEOUT_MS, maxBytes = MAX_WATCH_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(url); } catch (err) { reject(err); return; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      reject(new Error(`unsupported protocol: ${parsed.protocol}`));
      return;
    }
    const transport = parsed.protocol === 'https:' ? https : http;
    const req = transport.get(parsed, { timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`HTTP ${res.statusCode}`)); return; }
      const chunks = [];
      let bytes = 0;
      res.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          req.destroy(new Error('watch block response too large'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('watch block timeout')));
    req.on('error', reject);
  });
}

async function fetchWatchBlock(chat, who, getText = httpGetText) {
  if (!chat || (getText === httpGetText && isPlaceholderUrl(WATCH_URL))) return '';
  try {
    const url = `${WATCH_URL}/health/block?chat=${encodeURIComponent(chat)}&who=${encodeURIComponent(who)}`;
    const text = String(await getText(url)).trim();
    return text ? `\n\n${text}` : '';
  } catch (_) {
    return '';
  }
}

module.exports = { watchChatFor, fetchWatchBlock, httpGetText, isPlaceholderUrl, MAX_WATCH_BODY_BYTES };

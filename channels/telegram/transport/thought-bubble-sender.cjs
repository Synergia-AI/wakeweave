// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/*
 * thought-bubble-sender.cjs —— 将 AGY 采纳终稿的思考链以折叠气泡发到用户私聊。
 *
 * 硬边界：
 * 1) 只发给 PRIVATE_USERS 中的私聊正数 ID，绝不发进任何群聊（群聊思考也只发往用户私聊）；
 * 2) 纯展示：直接走裸 tg('sendMessage', { parse_mode: 'HTML', disable_notification: true })，
 *    绕过 inbox / history / publication / statusCard / semanticMemory；
 * 3) 允许用户在私聊手动引用回复该条思考气泡，回复会按普通私聊引用机制自然带入上下文；
 * 4) 超出 Telegram UTF-16 长度上限时严格按「译文在前、原文在后」拆条，绝不劈开代理对或 HTML 实体；
 * 5) 按 turnId 持久化去重账本（.thought-notice-sent.json，0600），桥重启不重发。
 */

const fs = require('node:fs');
const path = require('node:path');
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
const { redactSensitiveText } = require('../../../safety/safety.cjs');

const DEFAULT_LEDGER_FILE_NAME = '.thought-notice-sent.json';
const MAX_TELEGRAM_HTML_UNITS = 3800;
const BLOCKQUOTE_OPEN = '<blockquote expandable>';
const BLOCKQUOTE_CLOSE = '</blockquote>';

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function shortModel(model) {
  const s = String(model || '').trim();
  if (!s) return '';
  return s.replace(/^gemini-[\d.]+-/i, '');
}

function laneHeader(payload) {
  const lane = payload?.lane;
  let scope = '私聊';
  if (lane === 'heartbeat') scope = '心跳';
  else if (lane === 'group') {
    const title = String(payload?.chatTitle || '').trim();
    scope = title ? `群·${title.slice(0, 24)}` : '群聊';
  }
  const model = shortModel(payload?.model);
  return `💭 思考 · ${scope}${model ? ` · ${model}` : ''}`;
}

function isHighSurrogate(code) {
  return code >= 0xD800 && code <= 0xDBFF;
}

function safeUtf16Cut(text, target) {
  let end = Math.min(text.length, Math.max(1, target));
  if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) {
    end = Math.max(1, end - 1);
  }
  return end;
}

function splitForHtmlBudget(rawText, budgetUnits) {
  const text = String(rawText || '').trim();
  if (!text) return [];
  const cap = Math.max(400, budgetUnits);
  if (escapeHtml(text).length <= cap) return [text];

  const pieces = [];
  let rest = text;
  while (rest.length > 0) {
    if (escapeHtml(rest).length <= cap) {
      pieces.push(rest);
      break;
    }
    // 二分找最大原始切片，使其转义后 UTF-16 长度 <= cap
    let lo = 1;
    let hi = Math.min(rest.length, cap);
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (escapeHtml(rest.slice(0, mid)).length <= cap) lo = mid;
      else hi = mid - 1;
    }
    let cut = safeUtf16Cut(rest, lo);
    if (cut < rest.length && isHighSurrogate(rest.charCodeAt(cut - 1))) {
      cut = Math.max(2, cut - 1);
    }
    // 在切片后半段优先按段落/换行/句末断开
    const minBreak = Math.floor(cut * 0.55);
    let bestBreak = -1;
    for (const sep of ['\n\n', '\n', '。', '！', '？', '. ', '! ', '? ']) {
      const idx = rest.lastIndexOf(sep, cut - sep.length);
      if (idx >= minBreak) {
        const candidate = idx + sep.length;
        if (candidate > bestBreak && escapeHtml(rest.slice(0, candidate)).length <= cap) {
          bestBreak = candidate;
        }
      }
    }
    if (bestBreak > 0) cut = safeUtf16Cut(rest, bestBreak);
    if (cut <= 0) cut = Math.min(rest.length, 2);
    pieces.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).replace(/^\s+/, '');
  }
  return pieces.filter(Boolean);
}

function wrapExpandable(headerText, bodyText) {
  return `${escapeHtml(headerText)}\n${BLOCKQUOTE_OPEN}${escapeHtml(bodyText)}${BLOCKQUOTE_CLOSE}`;
}

function formatThoughtMessages(payload, { redact = redactSensitiveText, maxUnits = MAX_TELEGRAM_HTML_UNITS } = {}) {
  const thought = redact(String(payload?.thought || '').trim());
  if (!thought) return [];
  const baseHeader = laneHeader(payload);
  const status = payload?.translationStatus || 'failed';
  const translation = status === 'translated' || status === 'cached'
    ? redact(String(payload?.translation || '').trim())
    : '';
  const sameLanguage = status === 'same_language';

  let combinedBody;
  if (sameLanguage) {
    combinedBody = thought;
  } else if (translation) {
    combinedBody = `【译文】\n${translation}\n\n─── 原文 ───\n${thought}`;
  } else {
    combinedBody = `（译文暂未生成，先看原文）\n\n${thought}`;
  }

  const single = wrapExpandable(baseHeader, combinedBody);
  if (single.length <= maxUnits) return [single];

  // 超长拆条：译文全部在前，原文全部在后
  const overhead = escapeHtml(`${baseHeader} · 译文 (99/99)`).length + 1 + BLOCKQUOTE_OPEN.length + BLOCKQUOTE_CLOSE.length + 16;
  const bodyBudget = Math.max(400, maxUnits - overhead);
  const chunks = [];
  if (sameLanguage) {
    for (const part of splitForHtmlBudget(thought, bodyBudget)) chunks.push({ kind: '', text: part });
  } else if (translation) {
    for (const part of splitForHtmlBudget(translation, bodyBudget)) chunks.push({ kind: '译文', text: part });
    for (const part of splitForHtmlBudget(thought, bodyBudget)) chunks.push({ kind: '原文', text: part });
  } else {
    const origParts = splitForHtmlBudget(thought, bodyBudget);
    origParts.forEach((part, idx) => {
      const text = idx === 0 ? `（译文暂未生成，先看原文）\n\n${part}` : part;
      chunks.push({ kind: '原文', text });
    });
  }

  const total = chunks.length;
  return chunks.map((item, idx) => {
    const suffix = item.kind ? ` · ${item.kind} (${idx + 1}/${total})` : ` (${idx + 1}/${total})`;
    return wrapExpandable(`${baseHeader}${suffix}`, item.text);
  });
}

function resolveOwnerDmTarget(privateUsers) {
  if (!privateUsers || !privateUsers.size) return null;
  for (const raw of privateUsers) {
    const id = String(raw || '').trim();
    if (/^\d+$/.test(id)) return id;
  }
  return null;
}

function createThoughtBubbleSender({
  file,
  privateUsers,
  tg,
  redact = redactSensitiveText,
  log = () => {},
  keep = 500,
} = {}) {
  let sent = [];
  if (file) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(parsed)) sent = parsed.filter(id => typeof id === 'string');
    } catch (_) { sent = []; }
  }

  function remember(turnId) {
    sent = [...sent.filter(id => id !== turnId), turnId].slice(-keep);
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(sent), { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(tmp, 0o600); } catch (_) { /* ignore */ }
      fs.renameSync(tmp, file);
    } catch (error) {
      log(`[thought-bubble] 去重账本写入失败：${diagnosticError(error)}`);
    }
  }

  async function deliver(payload) {
    const turnId = typeof payload?.turnId === 'string' && payload.turnId ? payload.turnId : null;
    if (!turnId) return { sent: false, reason: 'missing-turn-id' };
    if (sent.includes(turnId)) return { sent: false, reason: 'duplicate' };
    const targetChatId = resolveOwnerDmTarget(privateUsers);
    if (!targetChatId || !privateUsers.has(targetChatId) || targetChatId.startsWith('-')) {
      log('[thought-bubble] 拒绝投递：未找到合法的私聊 owner 目标 ID');
      return { sent: false, reason: 'non-owner-target' };
    }
    const messages = formatThoughtMessages(payload, { redact });
    if (!messages.length) return { sent: false, reason: 'empty' };
    remember(turnId); // 先记再发：宁可偶发漏推，绝不重启刷屏
    try {
      for (const html of messages) {
        await tg('sendMessage', {
          chat_id: targetChatId,
          text: html,
          parse_mode: 'HTML',
          disable_notification: true,
        });
      }
      return { sent: true, parts: messages.length };
    } catch (error) {
      log(`[thought-bubble] 思考气泡发送失败（纯展示，不影响主回复）：${diagnosticError(error)}`);
      return { sent: false, reason: 'send-failed' };
    }
  }

  return { deliver };
}

module.exports = {
  DEFAULT_LEDGER_FILE_NAME,
  MAX_TELEGRAM_HTML_UNITS,
  escapeHtml,
  formatThoughtMessages,
  createThoughtBubbleSender,
};

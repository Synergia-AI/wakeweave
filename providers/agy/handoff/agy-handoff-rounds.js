// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const { createHash } = require('node:crypto');

// ── 小工具 ────────────────────────────────────────────────────────────────

let cachedEstimateTokens = null;
function getDefaultEstimator() {
  if (!cachedEstimateTokens) {
    try {
      cachedEstimateTokens = require('../../../core/history/conversation-history.js').estimateTokens;
    } catch (_) { /* fall back to the same pure estimator without loading history */ }
    if (typeof cachedEstimateTokens !== 'function') {
      cachedEstimateTokens = require('../../../core/history/history-round-projection.js').estimateTokens;
    }
  }
  return cachedEstimateTokens;
}
function defaultEstimateTokens(text) {
  return getDefaultEstimator()(text);
}

// 调用方注入的估算函数出错时不能把引擎带崩：退回默认估算。
function safeEstimator(estimateTokens) {
  const fn = typeof estimateTokens === 'function' ? estimateTokens : defaultEstimateTokens;
  return (text) => {
    try {
      const value = Number(fn(String(text || '')));
      return Number.isFinite(value) && value >= 0 ? value : defaultEstimateTokens(text);
    } catch (_) {
      return defaultEstimateTokens(text);
    }
  };
}

function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function shortHash(text) {
  return sha256(text).slice(0, 24);
}

// 与 conversation-history.js _causalKey（:502）同一规范：去重、转字符串、排序、| 连接。
function causalKeyOf(causalIds) {
  if (!Array.isArray(causalIds)) return null;
  const ids = [...new Set(causalIds.map((id) => (id == null ? '' : String(id))).filter(Boolean))].sort();
  return ids.length ? ids.join('|') : null;
}

/**
 * 一轮的稳定身份。active round 用 ts，逐字档 turn 用 at（两者在 appendTurn 里是同一个值）。
 * 既没有 ts 也没有 causalIds 的轮（只可能来自很老的 bootstrap）退回内容指纹。
 */
function roundKey(round) {
  if (!round || typeof round !== 'object') return null;
  const ts = typeof round.ts === 'string' && round.ts ? round.ts : null;
  const causal = causalKeyOf(round.causalIds);
  if (!ts && !causal) {
    return `content:${shortHash(JSON.stringify([String(round.user || ''), String(round.assistant || '')]))}`;
  }
  return `${ts || '-'}#${causal || '-'}`;
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return part;
      if (part && part.type === 'text') return String(part.text || '');
      if (part && (part.type === 'image' || part.type === 'image_url')) return '[图片]';
      return '';
    }).join('\n');
  }
  if (content == null) return '';
  return String(content);
}

/**
 * 把 renderRound 的结果规范成 [{role, text}]。
 * 返回 { ok, messages, error }；渲染抛错或形状不认识时 ok:false，调用方据此降级。
 */
function normalizeRendered(round, renderRound) {
  if (typeof renderRound !== 'function') return { ok: false, messages: [], error: 'renderRound 未注入' };
  let rendered;
  try {
    rendered = renderRound(round);
  } catch (error) {
    return { ok: false, messages: [], error: `renderRound 抛错：${diagnosticError(error)}` };
  }
  if (Array.isArray(rendered)) {
    const messages = [];
    for (const message of rendered) {
      if (!message || typeof message !== 'object') continue;
      const role = message.role === 'assistant' ? 'assistant' : message.role === 'user' ? 'user' : null;
      if (!role) continue;
      messages.push({ role, text: contentToText(message.content) });
    }
    return messages.length
      ? { ok: true, messages }
      : { ok: false, messages: [], error: 'renderRound 返回空消息数组' };
  }
  if (rendered && typeof rendered === 'object' && ('user' in rendered || 'assistant' in rendered)) {
    const messages = [];
    if (rendered.user != null) messages.push({ role: 'user', text: contentToText(rendered.user) });
    if (rendered.assistant != null) messages.push({ role: 'assistant', text: contentToText(rendered.assistant) });
    return messages.length
      ? { ok: true, messages }
      : { ok: false, messages: [], error: 'renderRound 返回的 user/assistant 都为空' };
  }
  return { ok: false, messages: [], error: 'renderRound 返回值形状不认识' };
}

// 轮与轮之间的边界标记。只加角色标签，不加时间戳（API 上下文里也没有），内容一个字不动。
const ROLE_LABEL = {
  user: '⟦user⟧',
  assistant: '⟦assistant · 你自己说的⟧',
};
function formatRoundMessages(messages) {
  return messages.map((message) => `${ROLE_LABEL[message.role]}\n${message.text}`).join('\n');
}

function renderRoundBody(round, renderRound) {
  const normalized = normalizeRendered(round, renderRound);
  if (!normalized.ok) return { ok: false, text: '', error: normalized.error };
  return { ok: true, text: formatRoundMessages(normalized.messages) };
}

/** 渲染一轮成交给 agy 的文字，供游标等需要核验内容指纹的调用方。 */
function renderRoundText(round, renderRound) {
  const rendered = renderRoundBody(round, renderRound);
  if (!rendered.ok) return { ok: false, text: '', hash: null, error: rendered.error };
  return { ok: true, text: rendered.text, hash: shortHash(rendered.text) };
}

function joinRounds(texts) {
  return texts.map((text) => `⟦一轮⟧\n${text}`).join('\n\n');
}

module.exports = { roundKey, causalKeyOf, renderRoundBody, renderRoundText, joinRounds, safeEstimator, getDefaultEstimator, sha256, shortHash };

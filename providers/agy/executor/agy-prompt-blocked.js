// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/*
 * agy-prompt-blocked.js —— 认出「上游输入过滤把这一段 prompt 拦了」的那句通知
 *
 * 被拦时 agy 没把 prompt 交给模型，1–3 秒就以 end_turn 回一句固定的英文正文（零思考、零工具、上下文不变）。
 * 它不是模型写的稿子，也不是截断：原来按截断自检会被误判成 AGY_PROMPT_TRUNCATED，或者被当成拒绝模板撤回重抽
 * （同一句 prompt 重发只会再被拦）。这里只做判定，怎么处置由调用方决定。纯函数，没有状态。
 *
 * 同一版本多次收到的上游拦截通知都以固定开头返回，因此使用开头识别。
 *   The prompt could not be submitted. The prompt contains sensitive words that violate Google's [Generative AI Prohibited Use policy](…). …
 * 只认开头这一句：模型自己的回复里转述这句话时不会恰好以它开头且不带工具调用。
 */

const { stripProviderRetryLines } = require('./agy-turn-result.js');

const PROMPT_BLOCKED_PREFIX_RE = /^The prompt could not be submitted\./i;

/**
 * segment：agy 这一段的结果（至少有 text；toolCalls 缺省按没有算）。
 * 1. 旧版：正文去掉首尾空白后以 `The prompt could not be submitted.` 开头、这一段没有任何工具调用 → true。
 * 2. 新版重试耗尽流：无工具调用，整段正文完全由上游内容安全过滤重试告警块（及 executor error 尾块）组成、
 *    剥除告警后无任何剩余回复正文 → true。若重试后恢复了正常正文，则留给 stripProviderRetryLines 仅剥告警、保留正文。
 */
function isPromptBlockedNotice(segment) {
  if (!segment || typeof segment !== 'object') return false;
  const toolCalls = Array.isArray(segment.toolCalls) ? segment.toolCalls : [];
  if (toolCalls.length) return false;
  const raw = String(segment.text || '').trim();
  if (!raw) return false;
  if (PROMPT_BLOCKED_PREFIX_RE.test(raw)) return true;
  if (raw.includes('\u26A0')) {
    const stripped = stripProviderRetryLines(raw);
    if (stripped.safetyBlockedCount > 0 && !stripped.text.trim()) return true;
  }
  return false;
}

module.exports = { isPromptBlockedNotice, PROMPT_BLOCKED_PREFIX_RE };

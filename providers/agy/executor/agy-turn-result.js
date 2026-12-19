// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/*
 * agy-turn-result.js —— 读 agy 一轮回来的东西：用量换成 usage 日志的形状、剥掉它自己的重试报错行、哪些算联网工具
 * （从 agy-main-executor.js 拆出，行为不变）。纯函数和常量，没有状态。
 */

// agy 自带的联网工具（真机工具栏里叫 search_web）；kind 按 ACP 的 ToolKind
const WEB_TOOL_NAMES = new Set(['search_web', 'web_search', 'fetch_url', 'web_fetch', 'read_url']);
const WEB_TOOL_KINDS = new Set(['search', 'fetch']);

// ACP 的 usage 换成 usage 日志里 OpenAI 形状的字段，缺的就不写（_logUsage 自己按 !usage 记 usageMissing）。
// 引擎记缓存读、思考的字段和 API 轮一样：prompt_tokens_details.cached_tokens、completion_tokens_details.reasoning_tokens
// （heartbeat-runtime.js 读 cachedTokens、provider 记账的字段表都认这两个）。
// 真机 ACP 的 inputTokens 不含缓存读（样例：input 2233 + cachedRead 79216 + output 2011 = total 83460），
// 而 OpenAI 形状的 prompt_tokens 是含缓存的总输入，所以 prompt_tokens = inputTokens + cachedRead + cachedWrite。
// 原始 ACP 数另存一格 acpUsage 备查。
function usageForLog(acpUsage) {
  if (!acpUsage || typeof acpUsage !== 'object') return null;
  const num = (v) => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : undefined);
  const input = num(acpUsage.inputTokens);
  const cachedRead = num(acpUsage.cachedReadTokens);
  const cachedWrite = num(acpUsage.cachedWriteTokens);
  const out = {};
  if (input !== undefined || cachedRead !== undefined) out.prompt_tokens = (input || 0) + (cachedRead || 0) + (cachedWrite || 0);
  if (num(acpUsage.outputTokens) !== undefined) out.completion_tokens = num(acpUsage.outputTokens);
  if (num(acpUsage.totalTokens) !== undefined) out.total_tokens = num(acpUsage.totalTokens);
  if (cachedRead !== undefined) out.prompt_tokens_details = { cached_tokens: cachedRead };
  if (num(acpUsage.thoughtTokens) !== undefined) out.completion_tokens_details = { reasoning_tokens: num(acpUsage.thoughtTokens) };
  if (!Object.keys(out).length) return null;
  const raw = {};
  for (const key of ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens', 'thoughtTokens', 'totalTokens']) {
    if (num(acpUsage[key]) !== undefined) raw[key] = num(acpUsage[key]);
  }
  out.acpUsage = raw;
  return out;
}

/**
 * 客户端重试上游失败或内容过滤时可能把内部告警流进正文：
 *   1. `⚠ API error (attempt 1): UNAVAILABLE ...`
 *   2. `⚠ Your previous response was blocked by content safety filters: ...`
 *      紧跟的引导行 `Please provide a response that complies with content ...` 与 `Retries remaining: N`
 *   3. `⚠ agent executor error: ...` 及紧跟的 `Output retries exhausted after N attempts`
 * 整行/整块剥掉并记入 removed，返回剥掉后的正文。行中转述（非行首 `⚠`）不误删。
 */
const PROVIDER_RETRY_LINE_RE = /^[ \t]*\u26A0\uFE0F?[ \t]*API error\b.*$/i;
const SAFETY_RETRY_HEAD_RE = /^[ \t]*\u26A0\uFE0F?[ \t]*Your previous response was blocked by content safety filters\b.*$/i;
const EXECUTOR_ERROR_HEAD_RE = /^[ \t]*\u26A0\uFE0F?[ \t]*agent executor error\b.*$/i;
const SAFETY_RETRY_FOLLOW_RE = /^[ \t]*(?:Please provide a response that complies with content (?:policies|safety guidelines)\b.*|Retries remaining:\s*\d+\.?|Output retries exhausted(?:\s+after\s+\d+\s+attempts)?\.?|The prompt could not be submitted\..*)$/i;

function stripProviderRetryLines(text) {
  const value = String(text || '');
  if (!value.includes('\u26A0')) return { text: value, removed: [], safetyBlockedCount: 0 };
  const removed = [];
  const kept = [];
  let inWarningBlock = false;
  let safetyBlockedCount = 0;
  for (const line of value.split('\n')) {
    const clean = line.replace(/\r$/, '');
    if (PROVIDER_RETRY_LINE_RE.test(clean)) {
      removed.push(clean.trim());
      inWarningBlock = false;
      continue;
    }
    if (SAFETY_RETRY_HEAD_RE.test(clean)) {
      removed.push(clean.trim());
      safetyBlockedCount += 1;
      inWarningBlock = true;
      continue;
    }
    if (EXECUTOR_ERROR_HEAD_RE.test(clean)) {
      removed.push(clean.trim());
      if (/content safety filters|prompt could not be submitted|prohibited use policy/i.test(clean)) {
        safetyBlockedCount += 1;
      }
      inWarningBlock = true;
      continue;
    }
    if (inWarningBlock) {
      if (!clean.trim()) {
        inWarningBlock = false;
        kept.push(line);
        continue;
      }
      if (SAFETY_RETRY_FOLLOW_RE.test(clean)) {
        removed.push(clean.trim());
        continue;
      }
      inWarningBlock = false;
    }
    kept.push(line);
  }
  if (!removed.length) return { text: value, removed, safetyBlockedCount: 0 };
  // 删行后开头留下的空行去掉，中间连着三个以上的换行收成两个
  return {
    text: kept.join('\n').replace(/^\s*\n/, '').replace(/\n{3,}/g, '\n\n').trimEnd(),
    removed,
    safetyBlockedCount,
  };
}

module.exports = {
  WEB_TOOL_NAMES,
  WEB_TOOL_KINDS,
  usageForLog,
  stripProviderRetryLines,
};

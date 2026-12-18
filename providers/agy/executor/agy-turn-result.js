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
 * 客户端重试上游失败时可能已经输出了一部分文字和用量：
 *   ⚠ API error (attempt 1): UNAVAILABLE (code 503): No capacity available for model … on the server
 * 这样的行当 agent_message_chunk 流进正文。整行删掉（开头、中间都删；行首可有空白，⚠ 后可有变体选择符，
 * 后面的文字以 API error 开头即算），返回剥掉后的正文和被删的行。
 */
const PROVIDER_RETRY_LINE_RE = /^[ \t]*\u26A0\uFE0F?[ \t]*API error\b.*$/i;
function stripProviderRetryLines(text) {
  const value = String(text || '');
  if (!value.includes('\u26A0')) return { text: value, removed: [] };
  const removed = [];
  const kept = [];
  for (const line of value.split('\n')) {
    if (PROVIDER_RETRY_LINE_RE.test(line.replace(/\r$/, ''))) removed.push(line.trim());
    else kept.push(line);
  }
  if (!removed.length) return { text: value, removed };
  // 删行后开头留下的空行去掉，中间连着三个以上的换行收成两个
  return { text: kept.join('\n').replace(/^\s*\n/, '').replace(/\n{3,}/g, '\n\n'), removed };
}

module.exports = {
  WEB_TOOL_NAMES,
  WEB_TOOL_KINDS,
  usageForLog,
  stripProviderRetryLines,
};

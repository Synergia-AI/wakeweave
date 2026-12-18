// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/*
 * agy-quota-notice.js —— 认出「这个号的额度用尽了」那句通知
 *
 * 线上实测（agy 1.5.10）：号的额度用尽时，agy 不按 JSON-RPC 报错，而是以 end_turn 交回一句短正文，
 * 零思考、零工具、上下文几乎不涨。服务端日志里同一刻记的是
 *   RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 166h19m58s.
 * 原来按截断自检会被误判成 AGY_PROMPT_TRUNCATED：反复开窗、最后悄悄退回 API，号池不知道要冷却、不换号、也不通知。
 * 这里只做判定，调用方判中后抛 AgyQuotaError，交给现有的额度处理（号池按「Resets in」记冷却、换号或全局冷却、通知一次）。
 * 纯函数，没有状态。
 *
 * 判定要四条同时成立，免得把模型自己聊到「额度」的正常回复误认成通知：
 *   正文去掉首尾空白后不长；这一段没有工具调用；送进去的东西没让上下文明显上涨（真交给模型的 prompt 会涨上千）；
 *   正文里有额度用尽的固定字样。
 */

const QUOTA_NOTICE_RE = /\bRESOURCE_EXHAUSTED\b|\bIndividual quota reached\b|\bquota (?:has been )?(?:reached|exhausted)\b|\bexhausted your quota\b/i;
const MAX_NOTICE_CHARS = 600;
const MAX_CONTEXT_GROWTH = 1024;

/**
 * segment：agy 这一段的结果（至少有 text；toolCalls 缺省按没有算）。
 * contextDelta：这一段让 agy 报的上下文涨了多少；不知道就传 null（只靠其余三条判）。
 */
function isQuotaNotice(segment, { contextDelta = null } = {}) {
  if (!segment || typeof segment !== 'object') return false;
  const toolCalls = Array.isArray(segment.toolCalls) ? segment.toolCalls : [];
  if (toolCalls.length) return false;
  const text = String(segment.text || '').trim();
  if (!text || text.length > MAX_NOTICE_CHARS) return false;
  if (contextDelta !== null && Number.isFinite(Number(contextDelta)) && Number(contextDelta) > MAX_CONTEXT_GROWTH) return false;
  return QUOTA_NOTICE_RE.test(text);
}

module.exports = { isQuotaNotice, QUOTA_NOTICE_RE, MAX_NOTICE_CHARS, MAX_CONTEXT_GROWTH };

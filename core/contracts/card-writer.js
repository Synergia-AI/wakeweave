// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/**
 * @callback CardWriter 生成一份候选正文，续写和提交由卡片业务负责。
 * @param {Array<{role: string, content: string}>} messages 有序的编纂要求、原料及上一稿
 * @param {object} meta 卡种、周期、来源或修订信息
 * @param {{effort?: string}} [options] 写手支持时使用的推理档位
 * @returns {Promise<string|{choices: Array, _providerMeta?: object}>} 正文或带结束原因与实际路由的模型响应
 * 失败抛出原写手错误；链耗尽时抛最后一个错误。HELPER_QUOTA_WAIT 连同原票据立即交给调用方。
 * 记忆 worker 内由写手在各自的 I/O 边界接收停止信号。可续接的外部票据
 * 随任务租约保存，匹配同一份写手输入后复用，停机不作为普通写手失败。
 */
function cardTextFromResponse(response) {
  if (typeof response === 'string') return response.trim();
  return String(response?.choices?.[0]?.message?.content || '').trim();
}

function cardFinishReasonFromResponse(response) {
  if (!response || typeof response === 'string') return null;
  return String(response?.choices?.[0]?.finish_reason || '').trim() || null;
}

// memoryDayCardWriterFallback：逗号分隔的写手名，按顺序排在主写手后面。认不出或没配凭证的跳过并记日志。
function dayWriterChain(primary, fallback, available, log = console.log) {
  const writers = [primary];
  for (const name of String(fallback || '').split(',').map((item) => item.trim()).filter(Boolean)) {
    const writer = available[name];
    if (typeof writer === 'function') writers.push(writer);
    else log(`[card-writer] 备用写手 ${name} 没配置，跳过`);
  }
  return writers;
}

module.exports = { cardTextFromResponse, cardFinishReasonFromResponse, dayWriterChain };

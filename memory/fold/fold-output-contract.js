// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { describeSummaryRefusal, isSafetyBlockedFinishReason } = require('../../safety/candidate-output.js');

// 上游审核可能返回成功 HTTP 状态却用拒答替代摘要。仅看传输状态会误把替代文字落库并把原料标为已归档。
// finish_reason 明示审核时换下一档，不在同档重复尝试。部分拒答也会返回 stop，所以继续检查正文是否为整段拒答。
// 判定见 candidate-output.js 的 describeSummaryRefusal（日卡、事件卡那道二次检查用的也是它）。
function foldRefusalRule(content) {
  const verdict = describeSummaryRefusal(content);
  return verdict.matched ? verdict.rule : null;
}

function assertFoldNotSafetyBlocked(data, station) {
  const choice = data?.choices?.[0];
  const finishReason = choice?.finish_reason;
  if (!isSafetyBlockedFinishReason(finishReason)) {
    const rule = foldRefusalRule(choice?.message?.content);
    if (!rule) return;
    const preview = String(choice?.message?.content || '').trim().slice(0, 40);
    const error = new Error(`折叠链 ${station} 正常收尾，但正文整段是拒答（${rule}，「${preview}」），不收该档结果`);
    error.code = 'FOLD_SAFETY_BLOCKED';
    error.finishReason = String(finishReason || '');
    error.refusalRule = rule;
    throw error;
  }
  const preview = String(choice?.message?.content || '').trim().slice(0, 40);
  const error = new Error(
    `折叠链 ${station} 返回 finish_reason=${finishReason}（上游审核顶替，`
    + `正文 ${preview.length ? `「${preview}」` : '为空'}），不收该档结果`,
  );
  error.code = 'FOLD_SAFETY_BLOCKED';
  error.finishReason = String(finishReason);
  throw error;
}

module.exports = { assertFoldNotSafetyBlocked };

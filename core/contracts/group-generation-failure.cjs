// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 只供群生成路径使用。普通网络错误和投递不明仍交原有策略。
function groupGenerationFailure(error) {
  switch (error?.code) {
    case 'SAFETY_TEMPLATE_EXHAUSTED':
      return '安全拒绝，重抽和换路已用尽';
    case 'RESPONSE_CONTRACT_INVALID':
    case 'GROUP_PROTOCOL_INVALID':
      return '群回复格式异常，未取得可发送的正文';
    case 'MODEL_EMPTY_RESPONSE':
      return '上游连续返回空稿，未取得可发送的正文';
    case 'MODEL_TRUNCATION_UNRESOLVED':
    case 'MODEL_OUTPUT_TOO_LONG':
    case 'MODEL_CONTINUATION_NO_PROGRESS':
      return '群回复截断，无法完成续写';
    default:
      return null;
  }
}

module.exports = { groupGenerationFailure };

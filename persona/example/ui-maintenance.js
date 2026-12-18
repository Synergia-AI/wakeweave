// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

module.exports = Object.freeze({
  DEAD_LETTER_REPLAY_ADVICE: '该消息暂无已提交的模型轮次。经管理员核对后才可重放。',
  DEAD_LETTER_REPORT_TITLE: '# Telegram 待处置事项',
  deadLetterReportSummary: (names, inventory) => `共 ${inventory.counts.incidents} 条，dead-letter ${inventory.counts.dead_letters} 条，`
    + `已记录模型轮次 ${inventory.counts.transcript_committed} 条，已确认送达 ${inventory.counts.outbound_acknowledged} 条，`
    + `待 ${names.owner} 核对 ${inventory.counts.pending_owner} 条。`,
  DEAD_LETTER_REPORT_COLUMNS: '| update | 时间 | 场景 | 内容形态 | 错误类别 | 模型轮次 | 送达确认 | 建议 | 管理员决定 |',
  RESTART_APPROVAL_REQUIRED: '请在管理员批准后，按维护命令的参数说明申请执行。',
  MEMORY_CARD_REPAIR_NOTE: '已批准的卡片修订会继续应用于同一周期的后续版本。',
});

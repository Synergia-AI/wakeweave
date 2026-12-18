// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { MAX_PROPOSALS_PER_MESSAGE, MAX_STATUS_BATCH_MESSAGES,
  SCHEMA_VERSION } = require('./status-card-limits');
const { appendStatusSpool, readStatusSpool } = require('./status-card-spool');
const { ingestOwnerMessages, parseProposalText } = require('./status-card-ingest');
const { StatusCardStore } = require('./status-card-store');
const { adjudicateStatusProposal, adjudicateStatusProposals } = require('./status-card-adjudication');
const { buildStatusProposalMessages, screenStatusSignal } = require('./status-card-proposals');
const { mutateCard } = require('./status-card-reducer');
const { renderStateCommand, renderStatusInjection,
  buildCardView, statusRulesBlock } = require('./status-card-presentation');
const { resolveWhenAt } = require('./status-card-time');
const { visibleMeals, visibleSleepEvents, visibleSymptoms } = require('./status-card-windows');

// 用户状态卡的持久化与读取接口。
// 模型仅提案，本地按用户逐字证据和现实语境逐项裁决。无法确定的场景话不应误写成现实状态。
// 静默只计时，过期状态归为未知。角色可以看到静默计时，延续虚构场景时不将时长写入对话。
// 活动等栏目各按有效期刷新，避免旧活动继续显示为当前。症状撤销要求唯一匹配，避免错误撤销影响照料。
// 每条消息至多三项事实，各自裁决。状态文件损坏时保留原件、告警，并从履历重放恢复。
//
// 单写者：engine 进程是 status.json 的唯一写者（worker 不碰），append-only 履历另存。

module.exports = {
  MAX_PROPOSALS_PER_MESSAGE,
  MAX_STATUS_BATCH_MESSAGES,
  appendStatusSpool,
  ingestOwnerMessages,
  readStatusSpool,
  SCHEMA_VERSION,
  StatusCardStore,
  adjudicateStatusProposal,
  adjudicateStatusProposals,
  buildStatusProposalMessages,
  mutateCard,
  parseProposalText,
  renderStateCommand,
  renderStatusInjection,
  statusRulesBlock,
  buildCardView,
  resolveWhenAt,
  screenStatusSignal,
  visibleMeals,
  visibleSleepEvents,
  visibleSymptoms,
};

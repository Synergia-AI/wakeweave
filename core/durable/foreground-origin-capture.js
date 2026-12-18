// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 前台回复提交历史后，把「这条回复的发布计划」作为来源记进收件箱（收件箱自己的 recordHeartbeatPublicationOrigin 落盘）。
// 它是投递元数据：Telegram 渠道的私聊、群聊路径在回复提交后调用；原来写在 heartbeat/publication 里，
// 渠道为此依赖心跳发布模块，心跳发布又反过来依赖渠道。正文原样搬来，heartbeat-publication-origin.js 照旧导出它。

function captureForegroundOrigin(inbox, metadata) {
  // The live client emits this marker after history commit. Do not infer it
  // from replayed:false, text, or a caller's draft. Healthy native receipts
  // already own delivery; origin is only needed before their first migration.
  if ((inbox.heartbeatPublicationReady && !inbox.heartbeatPublicationLegacyPending) || metadata?.publicationHistoryCommitMode !== 'append'
      || !metadata.publicationPlan?.currentEffectId) return null;
  return inbox.recordHeartbeatPublicationOrigin(metadata.publicationPlan);
}

module.exports = { captureForegroundOrigin };

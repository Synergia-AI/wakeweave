// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');

const fs = require('node:fs');
const path = require('node:path');
const { recallFromHubResult } = require('../recall/hub-memory.js');
const { renderStatusInjection } = require('../cards/status/status-card.js');
const { watchChatFor, fetchWatchBlock } = require('./watch-block.js');
const ownerCare = require('./owner-care.cjs');

async function resolveTurnRecall({ context, recallText, hubBase, service, log, recall = recallFromHubResult }) {
  // 记忆服务自动召回：3 秒超时，失败/无命中一律 null，
  // 注入只进本次 messages 不进 history（appendTurn 只存原始输入输出，不会膨胀）
  let recalledBlock = '';
  let recallReceipt = null;
  const recalled = await recall(recallText, {
    base: hubBase,
    ...(service && { service }),
    log,
    context: context.hubContext,
    // 召回话题窗：本轮的消息（谁发的、是不是 bot、回复谁）交给 hub-memory 挑最近几句人说的话
    messages: context.semanticMessages,
    targetMessageIds: context.allowedReplyToMessageIds,
    chatId: context.chatId,
  });
  if (recalled?.block) {
    recalledBlock = `\n\n【${runtimeName('collectiveLabel')}共享记忆·自动浮现】\n${recalled.block}\n（以上是记忆库按本条消息自动检索的相关记忆，自然地用，不必逐条回应${context.toolsAllowed ? '；想深挖可用 hub_search，标着节选的要看全文用 hub_get' : ''}）`;
    recallReceipt = recalled.receipt;
  }
  return { recalledBlock, recallReceipt };
}

function readStatusBlock(statusCardDir) {
  // 状态卡注入块（方案②，含静默计时+场景纪律）。只读 status.json（几百字节），
  // 写者是独立 status-worker；读失败不注入不报错——状态卡任何问题不影响对话。
  let statusBlock = '';
  if (statusCardDir) {
    try {
      const statusCard = JSON.parse(fs.readFileSync(path.join(statusCardDir, 'status.json'), 'utf8'));
      statusBlock = `\n\n${renderStatusInjection(statusCard, { now: Date.now() })}`;
    } catch (_) { /* 尚无卡或损坏：worker 负责报警，这里静默 */ }
  }
  return statusBlock;
}

function readWatchBlock(context, ownerIds, autonomous) {
  // 用户的手表块（外部健康数据服务提供）：私聊、心跳、自家人的群才有内容，外群拿到空串；
  // 每轮现取不进 history，跟状态卡一样放在 memoryBlock 之后，不打断前缀缓存。
  return fetchWatchBlock(watchChatFor(context, ownerIds, autonomous), runtimeName('agentKey'));
}

function readCareBlock() {
  // Read current care state for each turn. Missing or bad state must not block a reply.
  let careSystemBlock = '';
  try {
    if (ownerCare.careState().active) {
      const careText = ownerCare.careBlock();
      if (careText) careSystemBlock = `\n\n${careText}`;
    }
  } catch (_) { /* 她要的读不到：这一轮照常 */ }
  return careSystemBlock;
}

module.exports = { resolveTurnRecall, readStatusBlock, readWatchBlock, readCareBlock };

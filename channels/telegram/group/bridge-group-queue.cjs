// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { GroupConversationBatcher } = require('./group-batcher.cjs');
const { MAX_PARTS, MAX_TOTAL_IMAGE_BASE64_CHARS } = require('../../../core/contracts/request-parts-contract.js');

function createBatchSize(config) {
  const usesParts = (config.backendMode || 'agy') !== 'agy';
  const maxMessages = Math.max(1, Number(config.groupMaxPendingMessages || 24));
  const maxChars = Number(config.groupMaxPendingChars || 24000);
  const maxImages = Math.min(Number(config.groupMaxPendingImages || 8), usesParts ? MAX_PARTS - 2 : Infinity);

  return function batchSize(pending) {
    let chars = 0;
    let images = 0;
    let encoded = 0;
    for (const [index, message] of pending.entries()) {
      chars += String(message.text || '').length;
      images += message.images?.length || 0;
      if (usesParts) {
        // 每张图独立编码，末尾补位也计入请求总长。
        for (const image of message.images || []) encoded += Math.ceil((image.fileSize || 0) / 3) * 4;
      }
      // 一条收件不可拆成两次投递。即使单条正文过长，也让原有超限流程处理它。
      if (index > 0 && (index >= maxMessages || chars > maxChars || images > maxImages
        || encoded > MAX_TOTAL_IMAGE_BASE64_CHARS)) return index;
    }
    return pending.length;
  };
}

function createGroupQueue({ delivery: { completeGroupBatch, sendGroupReaction, holdGroupUnknownBatch, sendGroupReply },
  config, inbox, generateGroupReplies, notifyGroupFailure, batchReplyIndexes, groupWake, failedGroupChats,
  waitForBatchSettlement }) {
  return new GroupConversationBatcher({
    onStop(message) {
      try { require('../../../core/durable/group-stop').recordGroupStop(inbox, message); }
      catch (error) {
        // 追加与索引已完成时，压缩错误仍需上报，但必须先执行停止。
        if (!inbox.getOperationResult?.('group-stop:' + message.updateId)) throw error;
        return { committedError: error };
      }
    },
    generateReplies: generateGroupReplies,
    sendReply: async (chatId, reply, batch, shouldSend) => {
      const replyIndex = batchReplyIndexes.get(batch) || 0;
      batchReplyIndexes.set(batch, replyIndex + 1);
      try {
        const { stoppedUpdate } = require('../../../core/durable/group-stop');
        const allowed = () => !batch.some(item => stoppedUpdate(inbox, item.updateId)) && shouldSend();
        if (!allowed()) return false;
        return await sendGroupReply(chatId, reply, batch, allowed, replyIndex);
      } catch (error) {
        if (error?.deliveryOutcome === 'unknown' || error?.deliveryUnknown) {
          // 送达不明的群草稿需要保留，同时允许新消息继续入列。
          // 只有明确为未知的尝试才扣留，已知失败或关闭的目标照常处理。
          if (error.holdDeliveryUnknown !== false) error.holdDeliveryUnknown = true;
          if (holdGroupUnknownBatch(chatId, batch, error)) throw error;
        }
        const record = inbox.markGroupBatch(batch);
        if (!failedGroupChats.has(String(chatId)) && record?.batchId) {
          failedGroupChats.set(String(chatId), record.batchId);
        }
        throw error;
      }
    },
    onBatchComplete: completeGroupBatch,
    waitForBatchSettlement,
    notifyFailure: notifyGroupFailure,
    onReact: sendGroupReaction,
    log: console.log,
    // 群聊攒得比生成快时，频繁废弃现有草稿会一直没有回复。生成期间的新消息进入下一批，已写草稿继续投递。stop 由批处理器独立处理。
    // 引擎调用前收件账已冻结成员。迟到的同组图片也按下一批处理。
    regroupLateAlbumMembers: false,
    isImportantMessage: () => false,
    unimportantSupersedeThreshold: 0,
    // 入口已有在途上限，群内按每批额度顺序取走，等生成的消息也能被停止指令取消。
    maxPendingMessages: Infinity,
    batchSize: createBatchSize(config),
    // 超龄降级默认关闭，因为时间不能替代语义判断。仅显式配置时才启用极端情况下的退路。
    contextDemotionMs: Number(config.groupContextDemotionMs ?? 0),
    // 单条消息使用短窗口快速开始。生成期间的新消息留在 pending，前批送出后再按额度取下一批。多发送者使用适当长的窗口汇聚同轮消息。
    timing: {
      singleMessageMs: 200,
      sameSenderIdleMs: 1500,
      sameSenderMaxMs: 2500,
      multiSenderIdleMs: 1800,
      multiSenderMaxMs: 4000,
    },
    // 额度内的相册等齐再开批：最后一张入队后再静默 1.5 秒、且没有同组成员还在下载才开批，最多等 10 秒。设 0 关闭。
    albumQuietMs: Number(config.groupAlbumQuietMs ?? 1500),
    albumMaxWaitMs: Number(config.groupAlbumMaxWaitMs ?? 10000),
    // 启用群唤醒策略时，纯机器人批使用固定五秒窗口且不顺延，其他群沿用一般节奏。
    getTiming: (chatId, state) => groupWake.timingFor(chatId, state),
  });
}
module.exports = { createGroupQueue };

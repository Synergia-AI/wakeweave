// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
const { markOutboundLogged } = require('../../../core/durable/delivery-failure-metadata');

const { redactTelegramId } = require('../../../core/contracts/telegram-log-redact.cjs');

function createFrozenGroupReplay({ inbox, generateGroupReplies, sendGroupReaction, sendGroupReply, holdGroupUnknownBatch, failedGroupChats }) {
  async function dispatchExactGroupBatch(record) {
    if (!Array.isArray(record?.messages) || !record.messages.length) {
      throw new Error(`group-batch ${record?.batchId || 'unknown'} 缺 prepared messages`);
    }
    const recordedIds = [...new Set(record.updateIds.map(Number).filter(Number.isFinite))].sort((a, b) => a - b);
    const messageIds = [...new Set(record.messages.map((message) => Number(message.updateId)).filter(Number.isFinite))]
      .sort((a, b) => a - b);
    if (JSON.stringify(recordedIds) !== JSON.stringify(messageIds)) {
      throw new Error(`group-batch ${record.batchId} membership 与 prepared messages 不一致`);
    }
    const { stoppedUpdate } = require('../../../core/durable/group-stop');
    const shouldSend = () => !recordedIds.some(id => stoppedUpdate(inbox, id));
    if (!shouldSend()) {
      if (failedGroupChats.get(String(record.chatId)) === record.batchId) failedGroupChats.delete(String(record.chatId));
      return;
    }
    const startedAt = Date.now();
    const replies = await generateGroupReplies(record.messages, { superseding: false, replay: true });
    try {
      // 崩溃重放路径也要给已读回执：整批静默时贴 react 到最后一条，
      // 语义和 batcher 主路径完全一致，否则重放出来的沉默会退化成"没反应"。
      if (shouldSend() && !replies.length && replies._react) {
        const lastMessageId = record.messages.at(-1)?.messageId;
        if (lastMessageId) {
          await sendGroupReaction(record.chatId, lastMessageId, replies._react)
            .catch((error) => console.log(`[replay] react 失败 chat=${redactTelegramId(record.chatId)}: ${diagnosticError(error)}`));
        }
      }
      for (let index = 0; index < replies.length; index++) {
        if (!shouldSend()) break;
        await sendGroupReply(record.chatId, replies[index], record.messages, shouldSend, index);
      }
    } catch (error) {
      markOutboundLogged(error);
      console.log(`群聊出站失败 chat=${redactTelegramId(record.chatId)} messages=${record.messages.length}`);
      if (holdGroupUnknownBatch(record.chatId, record.messages, error)) throw error;
      if (!failedGroupChats.has(String(record.chatId))) failedGroupChats.set(String(record.chatId), record.batchId);
      throw error;
    }
    const chat = redactTelegramId(record.chatId);
    console.log(shouldSend()
      ? `群聊批次完成 chat=${chat} messages=${record.messages.length} replies=${replies.length} elapsed_ms=${Date.now() - startedAt}`
      : `静默指令取消草稿 chat=${chat}`);
    if (failedGroupChats.get(String(record.chatId)) === record.batchId) failedGroupChats.delete(String(record.chatId));
  }
  return dispatchExactGroupBatch;
}
module.exports = { createFrozenGroupReplay };

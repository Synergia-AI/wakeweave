// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
const { resolveDurableImages } = require('../../../core/durable/durable-image-paths.js');
const fs = require('node:fs');
const { MAX_IMAGE_BYTES } = require('../../../core/contracts/request-parts-contract.js');

function prepareImageParts(message) {
  const images = [];
  for (const [index, image] of message.images.entries()) {
    // 下载器记录实际落盘字节。旧收件可能缺这一项，重放时按已解析的缓存路径补齐。
    const fileSize = typeof image.data === 'string'
      ? Buffer.byteLength(image.data, 'base64')
      : image.fileSize ?? (image.path && fs.statSync(image.path, { throwIfNoEntry: false })?.size);
    if (fileSize > MAX_IMAGE_BYTES) {
      message.text += `\n第 ${index + 1} 张图片超过 ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)}MB，已跳过。`;
      continue;
    }
    images.push(fileSize === image.fileSize ? image : { ...image, fileSize });
  }
  message.images = images;
}

function createGroupIngress({ PRIVATE_USERS, config, IMAGE_CACHE_DIR, inbox, groupBatcher, rollbackGroupContextCursor }) {
  const groupSenderWindows = new Map();
  function allowGroupIngress(chatId, fromId, senderIsBot) {
    const now = Date.now();
    const key = `${chatId}:${fromId}`;
    const windowStart = now - 60_000;
    const recent = (groupSenderWindows.get(key) || []).filter((at) => at >= windowStart);
    const limit = PRIVATE_USERS.has(String(fromId))
      ? Number(config.groupOwnerMessagesPerMinute || 60)
      : senderIsBot
        ? Number(config.groupBotMessagesPerMinute || 12)
        : Number(config.groupUserMessagesPerMinute || 30);
    if (recent.length >= limit) return false;
    recent.push(now);
    groupSenderWindows.set(key, recent);
    return true;
  }

  async function enqueueGroupMessage(message, { deferCompletion = false, replay = false } = {}) {
    if (require('../../../core/durable/group-stop').stoppedUpdate(inbox, message.updateId)) {
      const outcome = { suppressed: true, reason: 'stop-instruction' };
      rollbackGroupContextCursor(String(message.chatId), outcome.reason);
      return { accepted: false, ...outcome, completion: Promise.resolve(outcome) };
    }
    const queuedMessage = {
      ...message,
      // 保留完整的群聊输入，积压仍由原有批处理调度吸收。
      text: String(message.text || ''),
      images: resolveDurableImages(message.images || [], { cacheDir: IMAGE_CACHE_DIR })
        .slice(0, Number(config.groupMaxImagesPerMessage || 4)),
    };
    if ((config.backendMode || 'agy') !== 'agy') prepareImageParts(queuedMessage);
    // prepared message 必须在任何 await/模型调用之前落盘。这样进程若在 pending
    // 防抖窗口或等待前一批发送时退出，重启可以直接按原文本/附件/顺序把连续消息
    // 重新灌回 batcher，而不是逐条重新跑 handle() 形成旧账。
    if (Number.isFinite(Number(queuedMessage.updateId))) {
      // 已经通过入口资格判断。先封住旧批，之后任一落盘点中断都不能恢复旧发言。
      groupBatcher.prepareStop?.(queuedMessage);
      inbox.markGroupQueued(queuedMessage.updateId, queuedMessage, replay);
    }
    const result = groupBatcher.enqueue(replay ? { ...queuedMessage, replay: true } : queuedMessage);
    // 每条 update 等待属于自己的批次完成，而不是观察整个 chat 是否 idle。
    // 这样后续持续进来的消息不会让早先 update 永远卡在 waitForIdle；生成或发送失败
    // 会由 completion 原样 reject，durable inbox 因而把对应 update 留作重放。
    const completion = result.completion.then((outcome) => {
      // 双游标：批被 batcher 丢弃（muted / stop 静默 / 熔断等）＝
      // 这段话没送到 角色 眼前——shown 回滚到 confirmed，下一批前情增量重新带上。
      // bridge-status 状态消息除外（那本来就不需要他看）。
      if (outcome?.suppressed && outcome.reason !== 'bridge-status') {
        rollbackGroupContextCursor(String(message.chatId), `批被丢弃:${outcome.reason}`);
      }
      return outcome;
    }).catch((error) => {
      // 生成/发送失败：同样回滚，durable retry 重放时会把丢失段重新打开
      rollbackGroupContextCursor(String(message.chatId), `批失败:${diagnosticError(error)}`);
      throw error;
    });
    const trackedResult = { ...result, completion };
    if (deferCompletion) return trackedResult;
    try {
      await completion;
      return trackedResult;
    } catch (error) {
      throw error;
    }
  }
  return { allowGroupIngress, enqueueGroupMessage };
}
// 兼容先写准备记录的旧版本。只信任入口已经校验过的准备稿，不解析原始收件。
function recoverPreparedStops(inbox) {
  const { isStopInstruction } = require('./group-batcher.cjs');
  const { recordGroupStop } = require('../../../core/durable/group-stop');
  for (const { state, updateId } of inbox.states.headers(['done'])) {
    if (state !== 'group-queued' || inbox.getOperationResult('group-stop:' + updateId)) continue;
    const message = inbox.getState(updateId)?.preparedMessage;
    if (message && !message.senderIsBot && Number(message.updateId) === Number(updateId)
        && isStopInstruction(message.stopInstructionText ?? message.text)) recordGroupStop(inbox, message);
  }
}

module.exports = { createGroupIngress, recoverPreparedStops };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
const { markOutboundLogged } = require('../../../core/durable/delivery-failure-metadata');
const { runtimeName } = require('../../../core/contracts/runtime-identity.cjs');
const { redactTelegramId, redactTelegramSender } = require('../../../core/contracts/telegram-log-redact.cjs');

const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');

const { deliverBufferedTurn, freezeDurableChunks } = require('../../../core/durable/durable-outbound.js');

function createPrivateMessageHandler({ tg, askAgent, currentUpdateId, inbox,
  heartbeatForegroundOutbox, sendMessage, notifyHeartbeatExperience, unknownRetryAfterMs }) {
  return async function processPrivateMessage(msg, context, text, images = []) {
    const chatId = String(msg.chat.id);
    const fromId = String(msg.from.id);
    const logChatId = redactTelegramId(chatId);
    const logFromId = redactTelegramId(fromId);
    console.log(`处理授权私聊 chat=${logChatId} from=${logFromId} sender=${redactTelegramSender(context.senderUsername || context.senderName)}`);
    const startedAt = Date.now();
    const beat = setInterval(() => tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {}), 4000);
    beat.unref();
    tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});

    // 先把完整模型轮次写进 raw transcript + active history，再开始 Telegram 出站。
    // 旧实现收到一个 streaming chunk 就立刻发送；若发了前两段后进程崩溃，history
    // 尚未 append，重放会重新生成不同文本却按 chunk index 跳过前两段，拼出混合回复。
    // 这里牺牲“边生成边看”的即时感，换取可证明的 crash 一致性：重放只会拿已持久化
    // 的原始 chunks，并用同一 delivery key 续发未确认段落。
    try {
      let publicationPlan = null, experienceNote = null;
      await deliverBufferedTurn({
        generate: (onChunk) => askAgent(text, context, images, 10, onChunk, meta => {
          publicationPlan = meta?.publicationPlan;
          if (meta?.heartbeatExperienceNote) experienceNote = meta.heartbeatExperienceNote;
          if (meta?.publicationHistoryCommitMode === 'append') require('../../../core/durable/foreground-origin-capture').captureForegroundOrigin(inbox, meta);
        }),
        getPublicationPlan: () => publicationPlan,
        resolveChunks: (finalText, chunks) => {
          const updateId = currentUpdateId();
          return Number.isFinite(Number(updateId)) ? freezeDurableChunks(inbox, Number(updateId), finalText, chunks) : chunks;
        },
        deliverPublication: async plan => {
          const result = await (await heartbeatForegroundOutbox(plan)).deliverPlan(plan);
          if (result.current?.status === 'abandoned') return result;
          if (result.current?.status !== 'acked') {
            const error = require('../../../core/durable/delivery-failure-metadata').publicationFailureError('私聊冻结稿件尚未全部送达', result.current, plan.currentEffectId);
            error.holdDeliveryUnknown = result.current?.status === 'delivery_unknown';
            throw error;
          }
          return result;
        },
        deliver: async (chunk, chunkIndex) => {
          try {
            await sendMessage(chatId, chunk.text, null, {
              deliveryKey: `update-${currentUpdateId() || msg.message_id}:chunk-${chunkIndex}`,
              deliveryUnknownRetryAfterMs: unknownRetryAfterMs,
            });
          } catch (error) {
            // 没有发布稿编号的旧回复也有冻结分片，结果未知时保留给人工，不能再次排入自动发送。
            if (error.deliveryOutcome === 'unknown' || error.deliveryUnknown) error.manualRetryOnly = true;
            error.deliveryFailure = true;
            throw error;
          }
        },
      });
      console.log(`回复发送完成 chat=${logChatId} from=${logFromId} elapsed_ms=${Date.now() - startedAt}`);
      void notifyHeartbeatExperience(experienceNote, '私聊');
    } catch (error) {
      if (error.deliveryFailure) {
        markOutboundLogged(error);
        console.error(`私聊出站失败 chat=${logChatId}，保留原稿与投递状态：${diagnosticError(error)}`);
        throw error;
      }
      if (error.code === runtimeName('inputCapacityError') || error.code === 'ENGINE_RECOVERY_PENDING' || error.circuitOpen) {
        console.log(`处理私聊失败 chat=${logChatId}: 本次尝试结束，原消息保留`);
      }
      if (error.code === runtimeName('inputCapacityError')) {
        await sendMessage(chatId, `这批输入超过当前传输容量，原始消息已保留、不会自动反复下载。`, null, {
          deliveryKey: `update-${currentUpdateId() || msg.message_id}:capacity`,
        }).catch((noticeError) => console.error(`容量提示未送达，仍保留原输入且不重下载：${diagnosticError(noticeError)}`));
        throw error;
      }
      if (error.code === 'ENGINE_RECOVERY_PENDING') throw error;
      if (error.circuitOpen) {
        // dormant 期间不能把未回答 update 当成功：继续抛给 durable dispatcher，
        // 由 paused 状态低频保留，人工清闸后原序恢复。
        error.pauseRetry = true;
        console.log(`[circuit] dormant 中，暂停并保留私聊 update chat=${logChatId}`);
        throw error;
      }
      console.error(`处理私聊失败 chat=${logChatId}: ${diagnosticError(error)}`);
      await sendMessage(
        chatId,
        error.manualRetryOnly || error.toolSideEffects
          ? '本轮已暂停自动重试，原消息已保留；需要先核对工具结果，再决定如何恢复。'
          : error.code === 'MODEL_EMPTY_RESPONSE'
            ? '本轮没有生成可发送的正文。原消息已保留，未标记为完成，错误已记录。'
            : requirePersonaSection('ui').PRIVATE_REPLY_FAILED,
        null,
        { deliveryKey: `update-${currentUpdateId() || msg.message_id}:error` },
      ).catch((noticeError) => {
        console.error(`私聊错误提示未送达，保留原始处理错误：${diagnosticError(noticeError)}`);
      });
      // 错误提示成功与否都不改变这一轮业务错误；把原错误继续交给 durable dispatcher，
      // 让瞬时 provider/Hub/磁盘故障在运行期间按退避重试。相同 error delivery key
      // 会阻止重试时重复刷提示，成功后再补发真正回答。
      throw error;
    } finally {
      clearInterval(beat);
    }
  };
}

module.exports = { createPrivateMessageHandler };

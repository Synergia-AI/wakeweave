// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { groupGenerationFailure } = require('../../../core/contracts/group-generation-failure.cjs');
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');
const { redactTelegramId } = require('../../../core/contracts/telegram-log-redact.cjs');
const { extractTextToolCalls } = require('../../../safety/text-tool-calls.js');

const { resolveDurableImages } = require('../../../core/durable/durable-image-paths.js');
const { MAX_PARTS, MAX_IMAGE_BYTES, MAX_TOTAL_IMAGE_BASE64_CHARS } = require('../../../core/contracts/request-parts-contract.js');
const { buildGroupBatchRequest } = require('./group-prompt.js');
const { parseBatchReplies } = require('./group-batcher.cjs');
const { TG_GROUP_REPLIES_V1, isValidResponseContract, parseRepliesShape } = require('../../../core/turn/response-contracts.js');
const { groupPackagingMode } = require('../../../core/turn/group-packaging.js');

function createGroupReplyGenerator({
  inbox, groupWake, currentBotLimit, readDynamicGroups, tg, imagesToAcpParts, groupCarry,
  groupPresenceFor, askEngineOrRecover, buildEngineRequestContext, batchPublicationPlans,
  batchExperienceNotes, groupIngressHint, failedGroupChats, sendMessage,
  IMAGE_CACHE_DIR, ALLOWED_GROUPS, BACKEND_MODE, PRIVATE_USERS, OWNER_WORK_EXCLUDED_GROUPS,
  groupPackaging = () => groupPackagingMode(),
}) {
  async function generateGroupReplies(batch, options) {
    const originalBatch = batch;
    batch = batch.map((message) => ({
      ...message,
      images: resolveDurableImages(message.images || [], { cacheDir: IMAGE_CACHE_DIR }),
    }));
    const chatId = batch.at(-1).chatId;
    // 逐阶段记录耗时，以定位桥端整批耗时与引擎计时之间的差额，尤其是成功但缓慢、原本没有发送日志的路径。
    const tEnter = Date.now();
    // provider 调用之前先把“这次到底是哪几条组成一批”永久记下来。若进程在模型完成、
    // 部分发送或 markDone 前崩溃，恢复路径会用这份 prepared batch 原样重放，不再让
    // 剩余 update 重新参与普通防抖而形成 subset/superset/overlap。
    // failedGroupChats records the first failure observed, not necessarily the
    // earliest unfinished batch. A later batch can fail while an older batch is
    // paused; using that map as the ordering authority deadlocks the older replay.
    //
    // 顺序检查必须先于 markGroupBatch。被前序挡住的输入还未调用模型，先持久化为多个小批会让故障恢复逐条补回并重复附带前情。
    // 保持各条等待输入未定型，等前序完成后一起交回批处理。
    const firstPendingId = batch
      .map((message) => Number(message.updateId))
      .filter((id) => Number.isFinite(id) && !inbox.isDone(id))
      .sort((a, b) => a - b)[0];
    const firstPendingUpdate = Number.isFinite(firstPendingId)
      ? (inbox.getStateHeader ? inbox.getStateHeader(firstPendingId) : inbox.getState(firstPendingId))?.update || {
        update_id: firstPendingId,
        message: { chat: { id: chatId } },
      }
      : null;
    if (firstPendingUpdate && inbox.hasEarlierBlockedEntry(firstPendingUpdate)) {
      const error = new Error(`群 ${chatId} 有更早的 durable update 尚未恢复，后续 batch 保持有序等待`);
      error.code = 'GROUP_ORDER_BLOCKED';
      // 这是结构性等待，不是这条消息自己的失败。走默认的 markFailed 会按 2s 基数
      // 指数退避烧 attempts，约 62 秒就耗尽 6 次进 dead-letter——前序批只要一分钟
      // 内没恢复，同群后续消息就成批级联死信。改走 paused：不涨 attempts、到期
      // 自动再试，与断路器 circuitOpen 同一套语义。等待周期取 30s（markPaused 的
      // 下限）而不是断路器那种 5 分钟，因为前序批通常很快就恢复。
      error.pauseRetry = true;
      error.retryAfterMs = 30_000;
      throw error;
    }
    const durableBatch = inbox.markGroupBatch(batch);
    // 群叫醒法：纯 bot 的一批真正开始叫醒他时记一次（崩溃重放不重复记）。
    if (!options?.replay && groupWake.enabled(chatId)) {
      groupWake.countBatch(chatId, batch, currentBotLimit(chatId,
        ALLOWED_GROUPS.get(String(chatId)) || readDynamicGroups()[String(chatId)]).limit);
    }
    const tInbox = Date.now();
    const beat = setInterval(() => {
      tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
    }, 4000);
    beat.unref();

    try {
      tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
      // 这一批用哪一版包装只取一次，请求和事后存不存 look 快照用同一个答案。
      const packaging = groupPackaging();
      const images = batch.flatMap((message) => message.images || []);
      // agy 路线：图片路径已写在 groupRequest.modelText 主人那一行的「带图×n：路径」里，无需 base64 parts
      const batchImageParts = BACKEND_MODE === 'agy' ? [] : imagesToAcpParts(images);
      // 原物区：上一批留下的原图排在前面，这次的图排最后、紧挨着主人的话（顺序和 group-prompt 里的标号一致）。
      // 某张图读不出来就跳过那张，绝不因此挡住回复。
      const imageParts = [];
      const originals = [];
      if (BACKEND_MODE !== 'agy') {
        let remainingChars = MAX_TOTAL_IMAGE_BASE64_CHARS
          - batchImageParts.reduce((sum, part) => sum + part.data.length, 0);
        for (const item of groupCarry.carriedImages(chatId, batch)) {
          try {
            // 两段文字和本批原图优先，剩余位置才给前批留图。
            const remaining = MAX_PARTS - 2 - batchImageParts.length - imageParts.length;
            if (remaining <= 0 || remainingChars <= 0) break;
            const parts = [];
            for (const part of imagesToAcpParts(item.images || [])) {
              if (part.data.length > remainingChars || Buffer.byteLength(part.data, 'base64') > MAX_IMAGE_BYTES) continue;
              parts.push(part);
              remainingChars -= part.data.length;
              if (parts.length === remaining) break;
            }
            if (!parts.length) continue;
            imageParts.push(...parts);
            originals.push({ ...item, images: parts });
          } catch (error) {
            console.log(`[group-carry] 原物区跳过 msg#${item.messageId}：${diagnosticError(error)}`);
          }
        }
      }
      imageParts.push(...batchImageParts);
      const groupRequest = buildGroupBatchRequest(batch, {
        superseding: Boolean(options?.superseding),
        backendMode: BACKEND_MODE,
        // owner 标记依据发送者编号，防止群成员靠显示名冒充用户。
        ownerIds: [...PRIVATE_USERS],
        chatId,
        originals,
        looks: packaging === 'legacy' ? groupCarry.recentLooks(chatId) : [],
        packaging,
        openerNote: groupCarry.openerNote(),
        presence: groupPresenceFor(chatId),
      });
      if (originals.length) console.log(`[group-carry] chat=${redactTelegramId(chatId)} 原物区附图 ${originals.map((item) => `msg#${item.messageId}`).join(',')}`);
      // 超龄降级：回复目标白名单只含非 contextOnly 消息；协议层
      // 与模型输入共用同一个 targetMessageIds 来源，防止两份筛选规则发生漂移。
      const replyTargetIds = groupRequest.targetMessageIds;
      const tBuilt = Date.now();
      console.log(
        `[group-prompt] control_tokens_est=${groupRequest.controlTokensEstimate} `
        + `payload_tokens_est=${groupRequest.payloadTokensEstimate} messages=${batch.length} chat=${redactTelegramId(chatId)}`,
      );
      const tAsk0 = Date.now();
      // 图像放在两个说明段之间，最近的用户发言留在后段末尾以免淹没。
      // 两段按 \n 接起来就是 modelText，引擎里拼出来的文字一字不差。
      const groupParts = imageParts.length && groupRequest.modelLead !== undefined
        ? [{ type: 'text', text: groupRequest.modelLead }, ...imageParts, { type: 'text', text: groupRequest.modelTail }]
        : [{ type: 'text', text: groupRequest.modelText }];
      const raw = await askEngineOrRecover(
        groupParts,
        0,
        undefined,
        buildEngineRequestContext({
          isGroup: true,
          chatId,
          senderId: batch.at(-1)?.senderId,
          senderIsBot: batch.at(-1)?.senderIsBot,
          // 工具权限依据批次中真实用户发送者的编号。既有特定群规则仍单独处理。
          groupOwnerToolRequest: !OWNER_WORK_EXCLUDED_GROUPS.has(String(chatId))
            && batch.some((message) => !message.contextOnly && PRIVATE_USERS.has(String(message.senderId)) && !message.senderIsBot),
          // 显示用来源标签（窗口页/终端）：群名 + 这批最后一位发言者
          chatTitle: batch.at(-1)?.chatTitle || (ALLOWED_GROUPS.get(String(chatId))?.title) || '',
          senderName: batch.at(-1)?.senderName || '',
          causalIds: batch.map((message) => message.updateId).filter((id) => Number.isFinite(Number(id))),
          responseContract: TG_GROUP_REPLIES_V1,
          allowedReplyToMessageIds: replyTargetIds,
          historyUserText: groupRequest.historyText,
          controlTokensEstimate: groupRequest.controlTokensEstimate,
          payloadTokensEstimate: groupRequest.payloadTokensEstimate,
          semanticMessages: groupRequest.semanticMessages,
        }),
        meta => {
          if (meta?.publicationPlan) batchPublicationPlans.set(originalBatch, meta.publicationPlan);
          if (meta?.heartbeatExperienceNote) batchExperienceNotes.set(originalBatch, meta.heartbeatExperienceNote);
          if (meta?.publicationHistoryCommitMode === 'append') require('../../../core/durable/foreground-origin-capture').captureForegroundOrigin(inbox, meta);
        },
        batch.map(message => message.updateId),
      );
      for (const message of batch) groupIngressHint.finish(message.updateId); // TG delivery/rate limits do not own the model
      const tAsk1 = Date.now();
      if (!isValidResponseContract(TG_GROUP_REPLIES_V1, raw, {
        allowedReplyToMessageIds: replyTargetIds,
      })) {
        const error = new Error('群回复没有可发送的正文，原消息等待人工核对');
        error.code = 'GROUP_PROTOCOL_INVALID';
        throw error;
      }
      const rawReplies = parseBatchReplies(raw, replyTargetIds);
      const parsedReplies = rawReplies
        .map((reply) => ({ ...reply, text: extractTextToolCalls(reply.text).text.trim() }))
        .filter((reply) => reply.text);
      if (rawReplies._react) parsedReplies._react = rawReplies._react;
      // look 只在这里留作下一批的快照，parseBatchReplies 只取 replies，look 不会进群。
      try {
        groupCarry.rememberImages(chatId, batch);
        // 新版不再要 look；老窗里他照惯性写的也不存，免得旧版快照在新版里悄悄攒着。
        const look = packaging === 'legacy' ? parseRepliesShape(raw)?.look : null;
        if (typeof look === 'string' && look.trim()) groupCarry.rememberLook(chatId, look, replyTargetIds);
      } catch (error) {
        console.log(`[group-carry] 记录失败（不影响本批回复）：${diagnosticError(error)}`);
      }
      console.log(
        `[group-timing] chat=${redactTelegramId(chatId)} inbox=${tInbox - tEnter}ms `
        + `build=${tBuilt - tInbox}ms ask=${tAsk1 - tAsk0}ms parse=${Date.now() - tAsk1}ms`,
      );
      return parsedReplies;
    } catch (error) {
      if (groupGenerationFailure(error)) {
        error.manualRetryOnly = true;
        // 冻结批重放不经过批处理器的通知入口。
        if (options?.replay) {
          try { await notifyGroupFailure(chatId, error, batch); }
          catch (failure) { console.log('群待核通知失败：' + diagnosticError(failure)); }
        }
        throw error;
      }
      if (!failedGroupChats.has(String(chatId)) && durableBatch?.batchId) {
        failedGroupChats.set(String(chatId), durableBatch.batchId);
      }
      throw error;
    } finally {
      clearInterval(beat);
    }
  }

  async function notifyGroupFailure(chatId, error, batch) {
    const source = batch.at(-1)?.chatTitle || ALLOWED_GROUPS?.get(String(chatId))?.title || chatId;
    const reason = groupGenerationFailure(error);
    if (reason && error.groupNoticeAttempted) return;
    const targetUserId = [...PRIVATE_USERS][0];
    if (reason) {
      error.groupNoticeAttempted = true;
      const ids = batch.map(message => Number(message.updateId)).filter(Number.isSafeInteger);
      const key = `update-${ids[0]}:error`;
      // 老版发送器只查已确认的回执。遇到崩溃前已尝试、送达未明的通知也不重发。
      if (ids.some(id => {
        const prior = inbox.latestOutboundAttempt?.(id, key + ':part-0');
        return prior && prior.outcome !== 'not-sent';
      })) return;
      const disposition = `原消息仍在，已暂停自动处理。请在待核记录中核对本批（编号 ${ids.join('、')}）的发送和工具记录，确认未送达且可安全重试后再整批重排。`;
      const text = requirePersonaSection('ui').groupReplyFailed(requirePersonaSection('names'), source, disposition, reason);
      await sendMessage(targetUserId, text, null, {
        deliveryKey: key, relatedUpdateIds: ids, retryTransport: false,
      });
      return;
    }
    const { action } = require('../../../core/durable/durable-error-policy').classifyDurableError(error);
    const entries = batch.map(message => inbox.getStateHeader
      ? inbox.getStateHeader(message.updateId) : inbox.states.get(Number(message.updateId)));
    let disposition = '原消息及已有记录保留，处理状态待核对。';
    if (action === 'fail' && entries.length && entries.every(Boolean)) {
      disposition = entries.every(entry => Number(entry.attempts || 0) + 1 < inbox.maxAttempts)
        ? '原消息已保留，将按现有重试规则重新处理；后续批次暂时等待。'
        : '原消息已保留，本批已有消息达到自动重试上限，等待人工处理。';
    } else if (action === 'pause') {
      disposition = '原消息已保留，暂缓处理，将按现有规则恢复。';
    } else if (action === 'delivery-held') {
      disposition = '送达状态不明，原稿与发送记录已保留；不自动重发，等待人工核对。';
    } else if (action === 'operator-pause') {
      disposition = '原消息及已有记录保留，已暂停自动处理，等待人工核对。';
    } else if (action === 'delivery-unknown') {
      disposition = '送达状态不明，原稿与发送记录已保留，按现有投递规则处理。';
    }
    await sendMessage(
      targetUserId,
      requirePersonaSection('ui').groupReplyFailed(requirePersonaSection('names'), source, disposition, diagnosticError(error)),
    );
  }
  return { generateGroupReplies, notifyGroupFailure };
}

module.exports = { createGroupReplyGenerator };

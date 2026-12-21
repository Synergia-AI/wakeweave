// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const { getTelegramMessageText, hasTelegramImages, hasTelegramFiles, buildMessageTextWithAttachments } = require('../media/image-utils.cjs');
const { replaceEditedFollowUp, followUpPiece } = require('./telegram-album-batcher.js');
const { applyDurableFailure } = require('../../../core/durable/durable-error-policy.js');
const { redactTelegramId } = require('../../../core/contracts/telegram-log-redact.cjs');

// The caller supplies the same live engine and dispatcher that own this chat's in-flight turn.
function createOwnerEditHandlers({ inbox, PRIVATE_USERS, TOKEN, IMAGE_CACHE_DIR, FILE_CACHE_DIR,
  downloadTelegramImages, downloadTelegramFiles, telegramSemanticMessages, updateStorage,
  processPrivateMessage, getDispatcher, getEngine, buildEngineRequestContext, sendMessage }) {
  function uncertainOwnerEdit(error) {
    return Boolean(error?.deliveryOutcome === 'unknown' || error?.deliveryUnknown || error?.holdDeliveryUnknown ||
      error?.manualRetryOnly || error?.toolSideEffects || error?.requestId && !error?.engineResponseKnown ||
      ['ENGINE_RECOVERY_PENDING','TETHER_INFERENCE_AMBIGUOUS','TETHER_DELIVERY_AMBIGUOUS'].includes(error?.code));
  }
  async function processEditedMedia(msg, context, body, members) {
    const images = [], files = [], notes = [], semanticMessages = [];
    for (const m of members) {
      const image = await downloadTelegramImages(m, {token:TOKEN, cacheDir:IMAGE_CACHE_DIR, log:console.log});
      const file = await downloadTelegramFiles(m, {token:TOKEN, cacheDir:FILE_CACHE_DIR, log:console.log});
      images.push(...image.images); files.push(...file.files); notes.push(...image.notes, ...file.notes);
      semanticMessages.push(...telegramSemanticMessages(m, getTelegramMessageText(m), [...image.images, ...file.files], members.length === 1 ? context.updateId : `${context.updateId}:member:${m.message_id}`));
    }
    return updateStorage.run({updateId:context.updateId, relatedUpdateIds:[context.updateId]}, () =>
      processPrivateMessage(msg, {...context, semanticMessages},
        buildMessageTextWithAttachments(body, images, files, notes, {includeLocalPaths:true}), images));
  }

  async function handleEditedMessage(upd, beforeEffect = null) {
    const msg = upd.edited_message;
    if (!msg || !msg.chat || msg.chat.type !== 'private') return;
    const chatId = String(msg.chat.id);
    const fromId = String(msg.from && msg.from.id);
    if (!PRIVATE_USERS.has(fromId)) return;
    const newText = getTelegramMessageText(msg);
    if (!newText && !hasTelegramImages(msg) && !hasTelegramFiles(msg)) return;

    const logChatId = redactTelegramId(chatId);
    console.log(`收到编辑消息 chat=${logChatId} messageId=${msg.message_id}`);
    // 连发合并：人类改的这条要是跟别的几条合成了一轮，那一轮记的是第一条的编号；
    // 撤回按第一条认，重答时用整轮原话、只把人类改的这一句换掉，同一轮里人类别的话一句都不丢。
    const pendingOriginal = inbox.pendingMessage(chatId, msg.message_id, { includeInflight: true });
    if (pendingOriginal?.state === 'received' && !pendingOriginal.attempts && !pendingOriginal.engineAcks?.length &&
        !pendingOriginal.engineRecovery && !pendingOriginal.preparedMessage &&
        !pendingOriginal.deliveryKey && !inbox.inflight.has(pendingOriginal.updateId)) {
      // Change the pending input in place, not its position, identity or existing attachment.
      inbox.append({ ...pendingOriginal, at: new Date().toISOString(),
        update: { ...pendingOriginal.update, message: { ...pendingOriginal.update.message, text: undefined, caption: undefined, caption_entities: undefined, entities: undefined, ...msg } } });
      return;
    }
    if (pendingOriginal && inbox.inflight.has(pendingOriginal.updateId) && !upd._editWaited) {
      const task = getDispatcher().activePrivateTask(pendingOriginal.updateId);
      if (task) await task.catch(() => {}); // includes the entire frozen batch
      else {
        // A direct owner edit also marks itself inflight without going through dispatch.
        const deadline = Date.now() + 5 * 60_000;
        while (inbox.inflight.has(pendingOriginal.updateId) && Date.now() < deadline)
          await new Promise(resolve => setTimeout(resolve, 200));
      }
      return handleEditedMessage({ ...upd, _editWaited: true }, beforeEffect);
    }
    const mergedBatch = inbox.followUpBatchForMessage(chatId, msg.message_id) || inbox.mediaAlbumForMessage(chatId, msg.message_id);
    const mergedDone = mergedBatch && mergedBatch.updateIds.every((id) => inbox.isDone(id));
    const turnMessageId = mergedDone ? mergedBatch.updates[0].message.message_id : msg.message_id;
    if (beforeEffect && pendingOriginal && (inbox.inflight.has(pendingOriginal.updateId) ||
        pendingOriginal.engineRecovery || pendingOriginal.preparedMessage || pendingOriginal.deliveryKey ||
        ['processing','delivery-held','delivery-unknown'].includes(pendingOriginal.state))) {
      beforeEffect(); // uncertain predecessor; hold this edit as well
      throw new Error('原消息结果未知，保留编辑待核对');
    }
    let result;
    beforeEffect?.();
    try {
      result = await getEngine().rewindLastTurn(buildEngineRequestContext({
        isGroup: false, chatId, senderId: fromId, sourceMessageId: turnMessageId,
      }));
    } catch (error) {
      console.error(`编辑触发的撤回失败: ${diagnosticError(error)}`);
      if (beforeEffect) throw error;
      return;
    }
    let editedText = newText, batchEdit = null;
    if (mergedDone && result.found) {
      const messages = mergedBatch.updates.map(update => (inbox.getState(update.update_id)?.update || update).message);
      const previous = inbox.latestFollowUpEdits(mergedBatch.batchId);
      const swapped = replaceEditedFollowUp(result.user, messages, previous, msg.message_id, newText);
      batchEdit = { batchId: mergedBatch.batchId, edits: swapped.edits };
      editedText = swapped.text;
      console.log(`[rewind] 编辑合并那一轮里的一条 messageId=${msg.message_id} turn=${turnMessageId} replaced=${swapped.replaced ? 1 : 0}`);
    }
    const previousTexts = mergedDone ? inbox.latestFollowUpEdits(mergedBatch.batchId) : {};
    const members = mergedDone ? mergedBatch.updates.map(u => {
      const m = (inbox.getState(u.update_id)?.update || u).message;
      return m.message_id === msg.message_id ? msg : (Object.hasOwn(previousTexts,m.message_id)
        ? { ...m, text: previousTexts[m.message_id], caption: undefined } : m);
    }) : [msg];
    const hasMedia = members.some(m => hasTelegramImages(m) || hasTelegramFiles(m));
    if (mergedDone && hasMedia) {
      // Rebuild from actual source members, not the old transcript's attachment descriptions.
      editedText = members.map((m,i) => followUpPiece(m, !i, getTelegramMessageText(m))).join('').trim();
      batchEdit = {batchId: mergedBatch.batchId, edits: {...previousTexts,[msg.message_id]: newText}};
    }
    const editContext = {
      isGroup: false, chatId, senderId: fromId, updateId: upd.update_id, sourceMessageId: turnMessageId,
      chatTitle: '', senderIsBot: false,
      senderUsername: String((msg.from && msg.from.username) || ''),
      senderName: [msg.from && msg.from.first_name, msg.from && msg.from.last_name].filter(Boolean).join(' ') || fromId,
      // （配合 SNb）：和正常私聊一样带上这条消息自己的 Telegram 时间，状态卡不再退回用模型调用那一刻。
      semanticMessages: telegramSemanticMessages(msg, editedText, [], upd.update_id),
    };
    // 撤回后重答的纯文字分支原来不在 updateStorage 里，发送不记账、分片 key 用的是 message_id；
    // 失败后自动重试改用 update 号当 key，已送达的分片会再发一遍。这里和媒体分支、重试路径用同一个 key 记账。
    // 只在这条已经记进收件档（durableTracked）时这样做；收件档写不进去时照旧直接答。
    let durableTracked = false;
    const processEdited = (id = upd.update_id) => hasMedia ? processEditedMedia(msg, {...editContext, updateId:id}, editedText, members)
      : durableTracked ? updateStorage.run({updateId:id, relatedUpdateIds:[id]}, () => processPrivateMessage(msg, {...editContext, updateId:id}, editedText, []))
        : processPrivateMessage(msg, editContext, editedText, []);
    if (!result.found) {
      // 被拦下（安全模板 roll 光、等重试或人工暂停）的那条没进历史，所以不是「最后一轮」；
      // 它还在收件箱里没答出来时，编辑就等于人类想用新文字重答。
      // 先就地替换收件档的文字并保留任务，成功后再销账，避免重答失败又无法恢复。
      const unanswered = inbox.pendingMessage(chatId, msg.message_id, { numeric: true, headerOnly: true });
      if (!unanswered || !inbox.adoptOwnerEdit(unanswered.updateId, msg)) {
        // 已答过的旧消息可能只是更正错别字或补充信息。保持静默，避免擅自重答。
        console.log(`[rewind] 编辑消息未命中最后一轮 chat=${logChatId} messageId=${msg.message_id} reason=${result.reason}`);
        return;
      }
      console.log(`[rewind] 编辑接管未答出的原消息 chat=${logChatId} messageId=${msg.message_id} update=${unanswered.updateId} from=${unanswered.state}`);
      await sendMessage(chatId, '收到修改，重新想一下…').catch(error => console.warn(`[rewind] 编辑提示未确认 update=${upd.update_id}：${diagnosticError(error)}`));
      // 带图/文件的这条一直在 updateStorage 里按原 update 号记原请求，而它此刻停在 operator-paused，
      // markEngineRecovery 必然拒绝，第一次必定失败、人类先收到两条错误提示，之后才由 retry loop 答出来。
      // 这里直接放回队列交给 retry loop（就是原来失败后才走到的那条路），不再先撞一次墙。纯文字这条不经过它，照旧直接答。
      if (hasMedia) {
        let requeued = false;
        try { inbox.requeueOperatorPaused(unanswered.updateId, 'owner-edit'); requeued = true; } catch (_) { /* 已不在暂停态 */ }
        if (requeued) {
          console.log(`[rewind] 编辑后的消息交给 retry loop 重答 update=${unanswered.updateId}`);
          return;
        }
      }
      try {
        await processEdited(unanswered.updateId);
      } catch (error) {
        // 外发重试入口只列投递稿，无法恢复人工暂停的入站消息。
        // 现在按改后的文字放回自动重试队列，和普通失败一样由桥自己再试。
        if (beforeEffect && uncertainOwnerEdit(error)) throw error;
        let requeued = false;
        try { inbox.requeueOperatorPaused(unanswered.updateId, 'owner-edit-retry'); requeued = true; } catch (_) { /* 已不在暂停态 */ }
        console.error(`[rewind] 编辑后的消息没答出来 update=${unanswered.updateId} requeued=${requeued}: ${diagnosticError(error)}`);
        await sendMessage(chatId, requeued
          ? '改过的这条这次没答出来，已经按你改后的文字放回队列，我会自己再试，你不用做什么。'
          : '改过的这条这次没答出来，原消息还留着。').catch(() => {});
        return;
      }
      inbox.supersedeByOwnerEdit(unanswered.updateId);
      return;
    }
    // 上一轮撤掉以后、新的答出来以前桥要是重启，旧的撤了、新的也不会再来（编辑不走收件档）。
    // 撤成以后先把改后的这条按它自己的 update 号记进收件档、标成正在处理：答成了销账，重启了由重放接着答。
    // 合并那一轮的改法里已经带着整轮原话和引用，就不再挂原消息的引用，编号记成那一轮的第一条，下次再改照样认得。
    const editUpdateId = Number(upd.update_id);
    const durableEdit = { update_id: editUpdateId, ...(batchEdit ? { batchEdit } : {}), ...(hasMedia ? { ownerEditMedia: {members, text: editedText} } : {}), message: { ...msg, ...(hasMedia ? {media_group_id: undefined} : {}), message_id: turnMessageId, text: editedText,
      ...(mergedDone ? { reply_to_message: undefined, caption: undefined } : {}) } };
    let tracked = false;
    try { tracked = inbox.receive(durableEdit) === true; if (tracked) inbox.markProcessing(editUpdateId); } catch (_) { /* 收件档不可写：照旧直接答 */ }
    durableTracked = tracked && inbox.inflight.has(editUpdateId);
    await sendMessage(chatId, '收到修改，重新想一下…').catch(error => console.warn(`[rewind] 编辑提示未确认 update=${upd.update_id}：${diagnosticError(error)}`));
    try {
      await processEdited();
      if (tracked) inbox.markDone(editUpdateId);
    } catch (error) {
      // 上一轮已撤回且重答失败时，把编辑后的原文按自身 update 号写入收件档并自动重试。只有收件档也不可写时才请用户重发。
      if (beforeEffect && uncertainOwnerEdit(error)) {
        if (tracked) inbox.inflight?.delete?.(editUpdateId);
        throw error;
      }
      let requeued = false;
      if (tracked) {
        try { requeued = !['operator-paused', 'dead-letter', 'delivery-held'].includes(applyDurableFailure(inbox, editUpdateId, error)?.state); }
        catch (_) { /* 照下面那条路 */ }
        inbox.inflight?.delete?.(editUpdateId);
      }
      if (!requeued) { try { requeued = inbox.receive(durableEdit) === true; } catch (_) { /* 收件档不可写 */ } }
      console.error(`[rewind] 撤回后重答失败 chat=${logChatId} messageId=${msg.message_id} requeued=${requeued}: ${diagnosticError(error)}`);
      await sendMessage(chatId, requeued
        ? '改过的这条这次没答出来，已经按你改后的文字放回队列，我会自己再试，你不用做什么。'
        : '改过的这条我没答出来，上一轮已经撤回了，麻烦你把改后的话再发一次。').catch(() => {});
    }
  }
  return { handleEditedMessage, processEditedMedia };
}

module.exports = { createOwnerEditHandlers };

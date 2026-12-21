// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../contracts/diagnostic-error.cjs');
const { runtimeName } = require('../contracts/runtime-identity.cjs');
const { redactTelegramBatchId } = require('../contracts/telegram-log-redact.cjs');

const { replayFailureLabel } = require('./delivery-failure-metadata');
const { applyDurableFailure } = require('./durable-error-policy.js');

function createDurableDispatcher({
  inbox,
  dispatchUpdate,
  dispatchGroupBatch,
  dispatchGroupRun = null,
  albumPlanner = null,
  followUpPlanner = null,
  isRecoveryUpdate = () => false,
  selectRecoveryCandidate = null,
  notifyDeadLetter = async () => {},
  notifyDeliveryHeld = async () => {},
  onEngineResultSettled = () => {},
  retryIntervalMs = 1000,
  log = console.log,
} = {}) {
  if (!inbox || typeof dispatchUpdate !== 'function' || typeof dispatchGroupBatch !== 'function') {
    throw new Error('DurableDispatcher 缺少 inbox/dispatchUpdate/dispatchGroupBatch');
  }
  const retryingChats = new Set();
  let timer = null;
  let draining = false;
  const work = require('../session/maintenance-drain').createTaskDrain();
  const activeGroupBatches = new Map();
  const activeUpdates = new Map();
  const activeChats = new Set();

  async function failOne(updateId, error) {
    // 断路器、结构性等待和 provider 全局容量故障统一走 paused：保留原文与
    // attempts，低频恢复；普通的消息级错误才消费 attempts 并最终 dead-letter。
    const previous = inbox.getStateHeader(updateId);
    const state = applyDurableFailure(inbox, updateId, error);
    if (error?.engineResponseKnown && previous?.engineRecovery) onEngineResultSettled(previous.engineRecovery);
    if (state.disposition === 'delivery-unknown-held-no-replay'
      && previous?.disposition !== state.disposition) {
      try { await notifyDeliveryHeld(state); } catch (noticeError) {
        log(`[spool] 扣稿通知失败 update=${updateId}: ${diagnosticError(noticeError)}`);
      }
    }
    if (state.state === 'dead-letter') {
      try { await notifyDeadLetter(state); } catch (noticeError) {
        log(`[spool] dead-letter 通知失败 update=${updateId}: ${diagnosticError(noticeError)}`);
      }
    }
    return state;
  }

  async function processExactGroupBatch(record, { replay = true } = {}) {
    if (!record?.batchId) throw new Error('exact group replay 缺 batchId');
    if (activeGroupBatches.has(record.batchId)) return activeGroupBatches.get(record.batchId);
    const chatId = String(record.chatId ?? `batch:${record.batchId}`);
    const firstPendingId = record.updateIds
      .map(Number)
      .filter((id) => Number.isFinite(id) && !inbox.isDone(id))
      .sort((a, b) => a - b)[0];
    if (!Number.isFinite(firstPendingId)) return;
    const firstPendingUpdate = inbox.getStateHeader(firstPendingId)?.update || {
      update_id: firstPendingId,
      message: { chat: { id: record.chatId } },
    };
    if (activeChats.has(chatId) || inbox.hasEarlierBlockedEntry(firstPendingUpdate)) {
      return { deferred: true, reason: 'same-chat-active' };
    }
    activeChats.add(chatId);
    const task = (async () => {
      const pendingIds = record.updateIds
        .map(Number)
        .filter((id) => Number.isFinite(id) && !inbox.isDone(id));
      if (!pendingIds.length) return;
      // markProcessing 也要在 try 内：批量标记中途抛错时，前面已标记的 id
      // 需要走同一个 failOne 收口进正常重试链，而不是留在 processing 态
      // 等下一次启动恢复才被发现。
      try {
        for (const id of pendingIds) inbox.markProcessing(id, replay);
        await dispatchGroupBatch(record);
        for (const id of pendingIds) {
          const recovery = inbox.getStateHeader(id)?.engineRecovery;
          inbox.markDone(id);
          if (recovery) onEngineResultSettled(recovery);
        }
      } catch (error) {
        for (const id of pendingIds) {
          if (!inbox.isDone(id)) await failOne(id, error);
        }
        throw error;
      }
    })().finally(() => {
      activeGroupBatches.delete(record.batchId);
      activeChats.delete(chatId);
    });
    activeGroupBatches.set(record.batchId, task);
    return task;
  }

  async function processPrivateAlbum(record, { replay = false } = {}) {
    const primaryId = Number(record.primaryUpdateId);
    if (activeUpdates.has(primaryId)) return activeUpdates.get(primaryId);
    const pendingIds = record.updateIds.map(Number).filter((id) => !inbox.isDone(id));
    if (!pendingIds.length) return;
    const firstPending = record.updates.find((update) => Number(update.update_id) === pendingIds[0]);
    const chatId = String(record.chatId);
    if (activeChats.has(chatId) || inbox.hasEarlierBlockedEntry(firstPending)) {
      return { deferred: true, reason: 'same-chat-active' };
    }
    activeChats.add(chatId);
    const task = (async () => {
      try {
        for (const id of pendingIds) inbox.markProcessing(id, replay);
        // 连发合并那一批用收件档里最新的原文：人类在排队时改过某一条，改后的字要进这一轮。相册照旧用冻结时的原文。
        const followUp = record.state === 'followup-batch';
        const members = followUp ? record.updates.map((update) => inbox.getState(Number(update.update_id))?.update || update) : record.updates;
        await dispatchUpdate(members[0], {
          replay,
          albumMessages: members.slice(1).map((update) => update.message),
          relatedUpdateIds: record.updateIds,
          causalIds: record.causalIds,
          albumBatchId: record.batchId,
          ...(followUp ? { followUp: true } : {}),
        });
        const recoveries = pendingIds.map(id => inbox.getStateHeader(id)?.engineRecovery).filter(Boolean);
        if (followUp) inbox.markFollowUpDone(record);
        else inbox.markAlbumDone(record);
        for (const recovery of recoveries) onEngineResultSettled(recovery);
      } catch (error) {
        for (const id of pendingIds) await failOne(id, error);
        throw error;
      }
    })().finally(() => {
      activeUpdates.delete(primaryId);
      activeChats.delete(chatId);
    });
    activeUpdates.set(primaryId, task);
    return task;
  }

  async function processUpdate(update, { replay = false } = {}) {
    const updateId = Number(update?.update_id);
    if (!Number.isFinite(updateId)) return;
    update = inbox.getState(updateId)?.update || update; // pending owner edits supersede stale queued objects
    const frozenAlbum = inbox.albumBatchForUpdate?.(updateId);
    if (frozenAlbum) return processPrivateAlbum(frozenAlbum, { replay });
    if (inbox.isDone(updateId)) return;
    if (activeUpdates.has(updateId)) return activeUpdates.get(updateId);
    const chatId = inbox.chatIdForUpdate(update);
    const recovery = isRecoveryUpdate(update);
    if (activeChats.has(chatId) || (!recovery && inbox.hasEarlierBlockedEntry(update))) {
      return { deferred: true, reason: 'same-chat-active' };
    }
    if (!recovery && albumPlanner && update?.message?.chat?.type === 'private') {
      if (inbox.hasLegacyCompletedAlbumSibling(update)) {
        const error = new Error('旧相册存在已完成成员但无 frozen membership；结果归属未知，保留待人工核对，不自动再次入模');
        error.code = runtimeName('albumIdentityError');
        error.manualRetryOnly = true;
        await failOne(updateId, error);
        throw error;
      }
      const plan = albumPlanner.plan(update, inbox.pendingUpdates(albumPlanner.pendingOptions?.(update)));
      if (plan.action === 'wait') return { deferred: true, reason: 'album-window' };
      if (plan.action === 'merge') {
        if (Number(plan.updates[0]?.update_id) !== updateId) return { deferred: true, reason: 'album-follower' };
        const record = inbox.markAlbumBatch(plan.updates);
        const result = await processPrivateAlbum(record, { replay });
        if (!result?.deferred) albumPlanner.forget(plan.batchKey);
        return result;
      }
    }
    if (!recovery && typeof followUpPlanner === 'function' && update?.message?.chat?.type === 'private') {
      const followers = followUpPlanner(update, inbox.pendingEntries(followUpPlanner.pendingOptions?.(update)), {
        isRecoveryUpdate, isBatched: (id) => Boolean(inbox.albumBatchForUpdate?.(id) || inbox.groupBatchForUpdate(id)) });
      if (followers.length) {
        const record = inbox.markFollowUpBatch([update, ...followers]);
        log(`[spool] 私聊连发合成一轮 updates=${record.updateIds.join(',')}`);
        return processPrivateAlbum(record, { replay });
      }
    }
    activeChats.add(chatId);
    const task = (async () => {
      const memberIds = [updateId];
      // markProcessing 放 try 内：批量标记中途抛错时，已标记的 id 走同一个
      // failOne 收口进重试链（与 processExactGroupBatch 同一姿势）。
      try {
        for (const id of memberIds) inbox.markProcessing(id, replay);
        await dispatchUpdate(update, {
          replay,
          relatedUpdateIds: [updateId],
        });
        for (const id of memberIds) {
          const recovery = inbox.getStateHeader(id)?.engineRecovery;
          inbox.markDone(id);
          if (recovery) onEngineResultSettled(recovery);
        }
      } catch (error) {
        for (const id of memberIds) await failOne(id, error);
        throw error;
      }
    })().finally(() => {
      activeUpdates.delete(updateId);
      activeChats.delete(chatId);
    });
    activeUpdates.set(updateId, task);
    return task;
  }

  async function processEntry(entry, { replay = true } = {}) {
    const record = inbox.groupBatchForUpdate(entry.updateId);
    if (record) return processExactGroupBatch(record, { replay });
    return processUpdate(entry.update, { replay });
  }

  async function processEntryRun(entries, phase) {
    const processedBatches = new Set();
    for (let index = 0; index < entries.length && !draining;) {
      const entry = entries[index];
      const record = inbox.groupBatchForUpdate(entry.updateId);
      if (record) {
        index += 1;
        if (processedBatches.has(record.batchId)) continue;
        processedBatches.add(record.batchId);
        try { await processExactGroupBatch(record, { replay: true }); } catch (error) {
          log(`[spool] ${phase}${replayFailureLabel(error, '重放失败')} batch=${redactTelegramBatchId(record.batchId)}: ${diagnosticError(error)}`);
          return false;
        }
        continue;
      }

      const chatType = entry.update?.message?.chat?.type;
      const isGroup = chatType === 'group' || chatType === 'supergroup';
      if (isGroup && typeof dispatchGroupRun === 'function') {
        const run = [];
        while (index < entries.length) {
          const candidate = entries[index];
          const candidateType = candidate.update?.message?.chat?.type;
          if (
            inbox.groupBatchForUpdate(candidate.updateId)
            || (candidateType !== 'group' && candidateType !== 'supergroup')
          ) break;
          run.push(candidate);
          index += 1;
        }
        try {
          await dispatchGroupRun(run, { replay: true, phase });
        } catch (error) {
          log(`[spool] ${phase}${replayFailureLabel(error, '重放群 pending 失败')} updates=${run.map((item) => item.updateId).join(',')}: ${diagnosticError(error)}`);
          return false;
        }
        continue;
      }

      index += 1;
      try { await processEntry(entry, { replay: true }); } catch (error) {
        log(`[spool] ${phase}${replayFailureLabel(error, '重放失败')} update=${entry.updateId}: ${diagnosticError(error)}`);
        return false;
      }
    }
    return true;
  }

  async function replayAll() {
    await processRecoveryUpdates();
    const runs = inbox.dueEntryRunsInOrder();
    await Promise.all(runs.map(async (entries) => {
      const record = inbox.groupBatchForUpdate(entries[0].updateId);
      const chatKey = String(record ? record.chatId : inbox.chatIdForEntry(entries[0]));
      if (retryingChats.has(chatKey)) return;
      retryingChats.add(chatKey);
      try { await processEntryRun(entries, '启动'); }
      finally { retryingChats.delete(chatKey); }
    }));
  }

  // 以前整个 retry loop 全局单飞，并 await 全部 run 跑完（群 run 要等
  // 整批发完，受限速群每条排 10 秒）。私聊被交给 retry loop 时，得等别的群批全部发完才会
  // 被看一眼，engine 侧私聊优先的设计在这里失效。改成按 chat 单飞：同一个 chat 仍严格串行，
  // 不同 chat 互不等待；正在重试的 chat 下一拍直接跳过。
  async function retryDue() {
    if (draining) return;
    await processRecoveryUpdates();
    const started = [];
    // 每个 chat 只取从队首开始、已经到期且未 inflight 的连续 run；不同 chat 并发。
    // 群 run 会整体重新灌回 batcher，私聊仍在 processEntryRun 内逐条严格串行。
    const available = head => {
      const record = inbox.groupBatchForUpdate(head.updateId);
      return !retryingChats.has(String(record ? record.chatId : inbox.chatIdForEntry(head)));
    };
    for (const entries of inbox.dueEntryRunsInOrder(undefined, available)) {
      if (draining) break;
      if (!entries?.length) continue;
      const record = inbox.groupBatchForUpdate(entries[0].updateId);
      const chatKey = String(record ? record.chatId : inbox.chatIdForEntry(entries[0]));
      if (retryingChats.has(chatKey)) continue;
      retryingChats.add(chatKey);
      started.push(processEntryRun(entries, '运行时').finally(() => retryingChats.delete(chatKey)));
    }
    await Promise.all(started);
  }

  async function processRecoveryUpdates() {
    // Select controls independently of the chat's blocked head, including after
    // restart. Live in-flight work still owns the chat; ordinary ordering stays.
    for (const entry of inbox.pendingEntries({ dueOnly: true, selectUpdate: selectRecoveryCandidate })) {
      if (draining) break;
      if (!isRecoveryUpdate(entry.update)) continue;
      try { await processUpdate(entry.update, { replay: true }); }
      catch (error) { log(`[spool] 恢复命令失败 update=${entry.updateId}: ${diagnosticError(error)}`); }
    }
  }

  function start() {
    if (timer || draining) return;
    timer = setInterval(() => work.track(retryDue()).catch((error) => log(`[spool] retry loop 崩溃：${diagnosticError(error)}`)), retryIntervalMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return {
    activePrivateTask: id => activeUpdates.get(inbox.albumBatchForUpdate?.(id)?.primaryUpdateId ?? id),
    processUpdate: (...args) => work.track(processUpdate(...args)),
    processExactGroupBatch: (...args) => work.track(processExactGroupBatch(...args)),
    replayAll: (...args) => work.track(replayAll(...args)),
    retryDue: (...args) => work.track(retryDue(...args)),
    start, stop,
    beginDrain() { draining = true; stop(); },
    drain: () => work.drain(),
  };
}

module.exports = { createDurableDispatcher };

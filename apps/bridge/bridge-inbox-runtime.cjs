// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');
const { createDurableDispatcher } = require('../../core/durable/durable-dispatcher.js');
const { DEFAULT_ALBUM_WINDOW_MS, createAlbumBatcher, planFollowUps } = require('../../channels/telegram/transport/telegram-album-batcher.js');
const { createPerKeySequencer } = require('../../channels/telegram/group/group-ingress-sequencer.js');
const { applyDurableFailure } = require('../../core/durable/durable-error-policy.js');

// Own the live dispatch queue, private album assembly, per-room sequencing and all
// in-flight promises. The caller can drain, but cannot mutate, the latter set.
function createInboxRuntime({ config, inbox, failedGroupChats, dispatchExactGroupBatch, isDeliveryRecoveryUpdate,
  updateStorage, PRIVATE_USERS, processEditedMedia, handle, sendMessage, writeDeliveryReviewSnapshot,
  tg, acknowledgeSettledEngineResult, enqueueGroupMessage, expectGroupAlbumMember = null }) {
  const inflightUpdates = new Set();
  const groupSettlements = new Map();

  // 相册聚合窗口：0 = 关闭，回到逐条行为。合并逻辑在 dispatcher 的
  // processUpdate 里（仅私聊）；群聊靠 batcher 攒批窗口天然合并，不走这条路。
  const albumWindowMs = config.albumWindowMs === undefined
    ? DEFAULT_ALBUM_WINDOW_MS
    : Math.max(0, Number(config.albumWindowMs) || 0);
  const albumBatcher = albumWindowMs > 0 ? createAlbumBatcher({ windowMs: albumWindowMs }) : null;

  const durableDispatcher = createDurableDispatcher({
    inbox,
    isRecoveryUpdate: isDeliveryRecoveryUpdate,
    selectRecoveryCandidate: update => String(update.message?.text || update.message?.caption || '').trimStart().startsWith('/'),
    albumPlanner: albumBatcher,
    // config.privateFollowUpMerge=false 关掉，回到严格一问一答。
    followUpPlanner: config.privateFollowUpMerge === false ? null : planFollowUps,
    dispatchUpdate: async (update, extras = {}) => updateStorage.run(
      { updateId: Number(update.update_id), relatedUpdateIds: extras.relatedUpdateIds || [Number(update.update_id)] },
      () => update.ownerEditMedia && update.message?.chat?.type === 'private' && PRIVATE_USERS.has(String(update.message.from?.id))
        ? processEditedMedia(update.message, {isGroup:false, chatId:String(update.message.chat.id),
          senderId:String(update.message.from.id), senderIsBot:false, senderUsername:String(update.message.from.username || ''),
          senderName:[update.message.from.first_name,update.message.from.last_name].filter(Boolean).join(' ') || String(update.message.from.id),
          chatTitle:'', updateId:Number(update.update_id), sourceMessageId:update.message.message_id},
          update.ownerEditMedia.text, update.ownerEditMedia.members)
        : handle(update.message, {
        updateId: Number(update.update_id),
        albumMessages: Array.isArray(extras.albumMessages) ? extras.albumMessages : [],
        causalIds: extras.causalIds || null,
        followUp: extras.followUp === true,
      }),
    ),
    dispatchGroupBatch: dispatchExactGroupBatch,
    onEngineResultSettled: acknowledgeSettledEngineResult,
    dispatchGroupRun: async (entries) => {
      const tasks = entries.map((entry) => ingestGroupUpdate(entry.update, {
        replay: true,
        preparedMessage: entry.preparedMessage || null,
      }));
      await Promise.all(tasks);
      const unfinished = entries
        .map((entry) => inbox.getStateHeader(entry.updateId))
        .filter((state) => state && state.state !== 'done');
      if (unfinished.length) {
        throw new Error(`群 pending 重放未全部完成：${unfinished.map((state) => `${state.updateId}:${state.state}`).join(',')}`);
      }
    },
    notifyDeadLetter: async (entry) => {
      const record = inbox.groupBatchForUpdate(entry.updateId);
      if (record && failedGroupChats.get(String(record.chatId)) === record.batchId) {
        failedGroupChats.delete(String(record.chatId));
      }
      return updateStorage.run({}, () => sendMessage(
        [...PRIVATE_USERS][0],
        requirePersonaSection('ui').updateDeadLetter(requirePersonaSection('names'), entry.updateId, entry.attempts, diagnosticError({ message: entry.error })),
        null,
        { trackDelivery: false },
      ));
    },
    notifyDeliveryHeld: async (entry) => {
      if (entry.update?.message?.chat?.type !== 'private') return;
      const id = String(entry.update.message.chat.id);
      if (!PRIVATE_USERS.has(id)) return;
      const key = require('../../safety/delivery-review-command').deliveryReviewToken(entry.publicationEffectId);
      void writeDeliveryReviewSnapshot();
      return updateStorage.run({}, () => tg('sendMessage', { chat_id: id,
        text: '这封回复已经写好，但 Telegram 没给完整的送达确认，可能只到了一部分。原稿留着，不会自己重发，后面的消息照常。点下面看原稿，缺哪段补哪段。',
        reply_markup: { inline_keyboard: [
          [{ text: '看原稿 / 补发', callback_data: `dr|s|${key}` }],
          [{ text: '所有没确认的信', callback_data: 'dr|l|1' }],
        ] } }));
    },
    retryIntervalMs: Number(config.inboxRetryIntervalMs || 1000),
    log: console.log,
  });

  // ---------- 群消息快路径（治"永远攒不成批"）----------
  // 群消息此前和私聊共用同一套 chat 级串行锁，一共三道：
  //   ① poll 循环的 inbox.hasEarlierBlockedEntry(upd)
  //   ② durableDispatcher.processUpdate 的 activeChats.has(chatId)
  //   ③ retry loop 的 dueEntriesInOrder（每 chat 只取最早一条）
  // 三道锁语义相同：同群前一条没 markDone 之前，后一条连 handle() 都进不去。而 markDone
  // 发生在生成+发送全部完成之后（10-25 秒），于是 A 生成期间到达的 B/C/D 全被挡在
  // batcher 之外——batcher 里那套"processing 期间进 pending、批次结束后 while 循环拾取"
  // 的攒批逻辑被完全架空，pending 恒为空。日志实证：1068 次批处理全是 messages=1，
  // 此时改合批定时或提示词都无效，因为批处理组件收不到后续消息。
  //
  // 快路径允许继续接收，同时串行执行并原子合并待处理批次：
  //   · 接收可继续：群消息落盘后立刻 markProcessing + handle()，不被同群前序 update 阻塞
  //   · 执行仍单飞：唯一的生成入口仍是 batcher.flush()，其首行 state.processing 就是单飞锁，
  //     同群任何时刻只有一个模型请求在跑，不会乱序、不会并发调用
  //   · 原子合批：enqueueGroupMessage 内部 await 的 completion 只在整批生成+发送完成时
  //     resolve；A 的批次发完后 batcher 的 while 循环一次取走期间攒下的全部 pending
  // 崩溃安全：markDone 只在 handle() 正常返回后写。入 pending 后崩溃 → update 停在
  // processing，重启由 replayPendingUpdates 走 dispatcher 的整批重放路径恢复；回复已发出
  // 但未 markDone 时崩溃 → deliveryKey 去重阻止重复发送。
  function isGroupChatUpdate(update) {
    const type = update?.message?.chat?.type;
    return type === 'group' || type === 'supergroup';
  }

  // 只串行“门禁 + 附件预处理 + durable queue + enqueue”这一小段，不等待模型生成。
  // 这样带图片的早消息不会被后到纯文本超车，同时 A 进入 batcher 后，BCDEF 仍能在
  // A 生成期间依次进入 pending；绝不恢复原先那把覆盖整个生成周期的 chat 大锁。
  const groupIngressSequencer = createPerKeySequencer();

  function ingestGroupUpdate(update, { replay = false, preparedMessage = null } = {}) {
    const updateId = Number(update?.update_id);
    if (!Number.isFinite(updateId) || inbox.isDone(updateId)) return Promise.resolve();
    // 私聊路径由 dispatcher 的 activeUpdates 去重，群路径原先没有对应的闸：poll 在
    // applyInflightBackpressure() 里 await 让出事件循环的窗口内，1 秒一次的 retry
    // timer 可能捡到同一条尚未 markProcessing 的 received 条目，两路各自入批——
    // 同一条消息进两份上下文，甚至被回复两次（出站去重按文本 hash，两次生成的
    // 文本不同就都发出去了）。inflight 由 markProcessing 同步写入，入口比对它
    // 即可封死这个窗口。
    if (inbox.inflight.has(updateId)) return Promise.resolve();
    const chatId = String(update?.message?.chat?.id ?? `update:${updateId}`);
    inbox.markProcessing(updateId, replay);
    // 相册成员在附件下载之前就先报到，群攒批会等整组入队再开批（group-album-hold.cjs）。
    const albumId = update?.message?.media_group_id;
    const settleAlbum = albumId && expectGroupAlbumMember ? expectGroupAlbumMember(chatId, albumId) : null;
    const prepared = groupIngressSequencer.run(chatId, () => updateStorage.run(
      { updateId },
      async () => {
        if (preparedMessage) {
          const queued = await enqueueGroupMessage(
            { ...preparedMessage, updateId },
            { deferCompletion: true, replay: true },
          );
          return { groupCompletion: queued.completion };
        }
        return handle(update.message, {
          updateId,
          deferGroupCompletion: true,
          replay,
        });
      },
    ));
    if (settleAlbum) prepared.then(settleAlbum, settleAlbum);
    // preparation 一完成就释放短序列锁；属于该消息的 completion 在外层继续等到整批
    // 生成/发送完成，再提交 done。后续消息因此能进入同一个 pending 批次。
    const task = prepared
      .then((result) => result?.groupCompletion)
      .then(() => {
        const recovery = inbox.getStateHeader(updateId)?.engineRecovery;
        if (!inbox.isDone(updateId)) inbox.markDone(updateId);
        acknowledgeSettledEngineResult(recovery);
      })
      .catch((error) => {
        // 同批落账若中途失败，已经成功提交的成员不可被别的成员错误降回失败态。
        if (inbox.isDone(updateId)) return;
        // 群快路径不经过 dispatcher.failOne，也必须和私聊使用同一错误策略，
        // 否则 provider 余额/额度故障会只在群里烧光 attempts 进入 dead-letter。
        const recovery = inbox.getStateHeader(updateId)?.engineRecovery;
        const state = applyDurableFailure(inbox, updateId, error);
        if (error?.engineResponseKnown) acknowledgeSettledEngineResult(recovery);
        console.error(
          `群消息 update ${updateId} 处理失败，已进入 ${state?.state || 'failed'}`
          + `${state?.nextRetryAt ? `，将在 ${new Date(state.nextRetryAt).toISOString()} 后重试` : ''}：${diagnosticError(error)}`,
        );
        // 快路径进死信时原来不通知人类（dispatcher.failOne 那条路才通知）。
        if (state?.state === 'dead-letter') {
          void updateStorage.run({}, () => sendMessage(
            [...PRIVATE_USERS][0],
            requirePersonaSection('ui').groupUpdateDeadLetter(requirePersonaSection('names'), updateId, state.attempts || '', diagnosticError(error)),
            null,
            { trackDelivery: false },
          )).catch(() => {});
        }
      })
      .finally(() => {
        groupSettlements.delete(updateId);
        inflightUpdates.delete(task);
      });
    groupSettlements.set(updateId, task);
    inflightUpdates.add(task);
    return task;
  }

  function processDurableUpdate(update, { replay = false } = {}) {
    const updateId = Number(update?.update_id);
    if (!Number.isFinite(updateId) || inbox.isDone(updateId)) return Promise.resolve();
    const task = durableDispatcher.processUpdate(update, { replay })
      .catch((error) => {
        const state = inbox.getStateHeader(updateId);
        console.error(
          `分派 update ${updateId} 失败，已进入 ${state?.state || 'failed'}`
          + `${state?.nextRetryAt ? `，将在 ${new Date(state.nextRetryAt).toISOString()} 后运行时重试` : ''}：${diagnosticError(error)}`,
        );
      })
      .finally(() => inflightUpdates.delete(task));
    inflightUpdates.add(task);
    return task;
  }

  async function applyInflightBackpressure() {
    const limit = Math.max(1, Number(config.maxInflightUpdates || 48));
    while (inflightUpdates.size >= limit) await Promise.race(inflightUpdates);
  }

  async function replayPendingUpdates() {
    const count = inbox.pendingCount();
    if (!count) return;
    console.log(`[spool] 启动恢复 ${count} 条未完成 update（已记录的群批次按原 membership 重放）`);
    await durableDispatcher.replayAll();
  }

  // Same low-frequency recovery opportunity as migration notices; no extra poller.
  async function waitForInflight() {
    while (inflightUpdates.size) await Promise.allSettled([...inflightUpdates]);
  }
  function waitForGroupBatchSettlement(batch) {
    return Promise.all(batch.map(message => groupSettlements.get(Number(message.updateId))));
  }
  return { durableDispatcher, replayPendingUpdates, isGroupChatUpdate, applyInflightBackpressure,
    ingestGroupUpdate, processDurableUpdate, waitForInflight, waitForGroupBatchSettlement };
}
module.exports = { createInboxRuntime };

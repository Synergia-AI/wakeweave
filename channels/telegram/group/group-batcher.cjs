// SPDX-License-Identifier: AGPL-3.0-only AND MIT
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
const { markOutboundLogged } = require('../../../core/durable/delivery-failure-metadata');

// Portions derived from Codex-tg-Bridge/src/group-batcher.mjs (MIT).
// Copyright (c) 2026 Codex-tg-Bridge contributors. See THIRD_PARTY_NOTICES.md.

const DEFAULT_TIMING = Object.freeze({
  singleMessageMs: 1000,
  sameSenderIdleMs: 1800,
  sameSenderMaxMs: 3000,
  multiSenderIdleMs: 2200,
  multiSenderMaxMs: 5000,
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const { PriorityTaskQueue } = require('../../../core/session/priority-task-queue.js');
const { runtimeName } = require('../../../core/contracts/runtime-identity.cjs');
const { redactTelegramId } = require('../../../core/contracts/telegram-log-redact.cjs');
const { GroupAlbumHold, albumIdsOf } = require('./group-album-hold.cjs');

function isStopInstruction(text) {
  const normalized = String(text || '')
    .replace(/@[A-Za-z0-9_]+/g, '')
    .replace(/[，,。.!！?？~～\s]/g, '');
  return /^(?:大家)?(?:先)?(?:别|不要)(?:再)?回(?:复)?(?:了)?$/.test(normalized)
    || /^(?:大家)?(?:先)?(?:安静|停|暂停|停止回复|别说话|不要说话)(?:一下|一会儿|了)?$/.test(normalized);
}

function isNonConversationalBotMessage(text) {
  const value = String(text || '');
  return value.startsWith('[bridge-status]')
    || /我这次没有顺利接上，错误已经留在本机日志里/.test(value)
    || /You've hit your usage limit|try again at .*?(?:AM|PM)|rate limit/i.test(value);
}

const { groupGenerationFailure } = require('../../../core/contracts/group-generation-failure.cjs');
const { parseBatchReplies } = require('./group-replies.cjs');

class GroupConversationBatcher {
  constructor({
    generateReplies,
    sendReply,
    notifyFailure,
    onBatchComplete = null,
    waitForBatchSettlement = null,
    onReact = null,
    log = console.log,
    timing = {},
    getTiming = null,
    isImportantMessage = null,
    unimportantSupersedeThreshold = 5,
    maxPendingMessages = 100,
    batchSize = null,
    contextDemotionMs = 0,
    onStop = null,
    honorStopInstructions = true,
    suppressNonConversationalBotMessages = true,
    regroupLateAlbumMembers = true,
    albumQuietMs = 0,
    albumMaxWaitMs = 10000,
  }) {
    this.generateReplies = generateReplies;
    this.sendReply = sendReply;
    this.notifyFailure = notifyFailure;
    this.onBatchComplete = typeof onBatchComplete === 'function' ? onBatchComplete : null;
    this.waitForBatchSettlement = waitForBatchSettlement;
    this.onReact = typeof onReact === 'function' ? onReact : null;
    this.log = log;
    this.timing = { ...DEFAULT_TIMING, ...timing };
    this.getTiming = typeof getTiming === 'function' ? getTiming : null;
    // 草稿防抖：只有"重要"消息才作废进行中的草稿。默认人类消息重要、bot 消息不重要。
    this.isImportantMessage = typeof isImportantMessage === 'function'
      ? isImportantMessage
      : (message) => !message.senderIsBot;
    // 不重要消息攒到这个数量也视为语境大变，触发重写（0 或负数 = 关闭该兜底）。
    this.unimportantSupersedeThreshold = unimportantSupersedeThreshold;
    this.batchSize = batchSize;
    this.maxPendingMessages = Math.max(1, Number(maxPendingMessages) || 100);
    // Optional age degradation prevents an adapter from serially replying to stale traffic.
    // 早于此毫秒数的消息标 contextOnly=true——调用方应把它们渲染成"前情背景、
    // 无需回复"。慢模型生成期间积压的旧消息由此免除回复义务，回复只对最新语境。
    // 0 = 关闭（默认，三处共用方保持旧行为）。至少保留最新一条为回复目标。
    this.contextDemotionMs = Math.max(0, Number(contextDemotionMs) || 0);
    this.onStop = onStop;
    this.honorStopInstructions = honorStopInstructions !== false;
    this.suppressNonConversationalBotMessages = suppressNonConversationalBotMessages !== false;
    // 一组相册（同一 media_group_id）整组进同一批；0 = 关闭，回到逐条攒批。
    this.regroupLateAlbumMembers = regroupLateAlbumMembers;
    this.albumHold = Number(albumQuietMs) > 0
      ? new GroupAlbumHold({ quietMs: albumQuietMs, maxWaitMs: albumMaxWaitMs })
      : null;
    this.chats = new Map();
  }

  getState(chatId) {
    const key = String(chatId);
    if (!this.chats.has(key)) {
      this.chats.set(key, {
        pending: [],
        firstPendingAt: 0,
        timer: null,
        processing: false,
        revision: 0,
        importantRevision: 0,
        muted: false,
        stopRevision: 0,
        botPausedUntil: 0,
        lastFailureNoticeAt: 0,
        albumRevision: 0,
        activeAlbums: new Set(),
      });
    }
    return this.chats.get(key);
  }

  /** 入站一看到相册成员就报到；附件处理完（入队或被挡掉）调返回的函数。 */
  expectAlbumMember(chatId, mediaGroupId) {
    if (!this.albumHold || mediaGroupId === undefined || mediaGroupId === null || mediaGroupId === '') return () => {};
    const settle = this.albumHold.announce(String(chatId), String(mediaGroupId));
    return () => {
      settle();
      const state = this.getState(chatId);
      if (state.pending.length && !state.processing) this.schedule(String(chatId), state);
    };
  }

  timingFor(chatId, state) {
    const override = this.getTiming ? this.getTiming(String(chatId), state) : null;
    return { ...this.timing, ...(override || {}) };
  }

  prepareStop(message) {
    if (!this.honorStopInstructions || message.senderIsBot
        || !isStopInstruction(message.stopInstructionText ?? message.text)) return false;
    const chatId = String(message.chatId);
    const state = this.getState(chatId);
    const id = Number(message.updateId);
    state.appliedStops ??= new Set();
    if (state.appliedStops.has(id)) return true;
    const result = this.onStop?.(message);
    // 持久记录一旦成功就同步取消。准备与正式入队之间即使写盘失败也不会放行旧批。
    if (Number.isSafeInteger(id)) state.appliedStops.add(id);
    state.muted = true;
    state.stopRevision += 1;
    for (const pending of state.pending) this.settleMessage(pending, { suppressed: true, reason: 'stop-instruction' });
    state.pending = [];
    state.firstPendingAt = 0;
    state.revision += 1;
    state.importantRevision += 1;
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    this.log(`群聊进入静默 chat=${redactTelegramId(chatId)} revision=${state.revision}`);
    if (result?.committedError) {
      this.log(`群停止已生效，后续收件账维护失败 chat=${redactTelegramId(chatId)}`);
      throw result.committedError;
    }
    return true;
  }

  enqueue(message) {
    const chatId = String(message.chatId);
    const state = this.getState(chatId);
    let settleResolve;
    let settleReject;
    const completion = new Promise((resolve, reject) => {
      settleResolve = resolve;
      settleReject = reject;
    });
    completion.catch(() => {});
    const delivery = { resolve: settleResolve, reject: settleReject, settled: false };
    const finish = (value) => {
      if (delivery.settled) return;
      delivery.settled = true;
      delivery.resolve(value);
    };

    if (
      this.suppressNonConversationalBotMessages
      && message.senderIsBot
      && isNonConversationalBotMessage(message.text)
    ) {
      this.log(`忽略 bridge 状态消息 chat=${redactTelegramId(chatId)} from=${redactTelegramId(message.senderId)}`);
      finish({ suppressed: true, reason: 'bridge-status' });
      return { accepted: false, reason: 'bridge-status', completion };
    }

    if (this.prepareStop(message)) {
      finish({ suppressed: true, reason: 'stop-instruction' });
      return { accepted: true, stopped: true, completion };
    }

    if (state.muted) {
      if (message.senderIsBot) {
        this.log(`静默中忽略 bot 消息 chat=${redactTelegramId(chatId)} from=${redactTelegramId(message.senderId)}`);
        finish({ suppressed: true, reason: 'muted' });
        return { accepted: false, reason: 'muted', completion };
      }
      state.muted = false;
      this.log(`Owner message cleared silence chat=${redactTelegramId(chatId)}`);
    }

    if (state.pending.length >= this.maxPendingMessages) {
      const error = new Error(`group queue full chat=${redactTelegramId(chatId)} limit=${this.maxPendingMessages}`);
      delivery.settled = true;
      delivery.reject(error);
      return { accepted: false, reason: 'queue-full', completion };
    }

    const receivedAt = Number(message.receivedAt || Date.now());
    if (!state.pending.length) state.firstPendingAt = receivedAt;
    state.pending.push({ ...message, chatId, receivedAt, _delivery: delivery });
    state.revision += 1;
    if (this.isImportantMessage(message)) state.importantRevision += 1;
    const albumId = albumIdsOf([message]).values().next().value;
    if (this.albumHold && albumId !== undefined) {
      this.albumHold.touch(chatId, albumId);
      // 同组的图在这一批生成中途才到：这一稿只看到了半组，不能发出去。
      if (this.regroupLateAlbumMembers && state.processing && state.activeAlbums.has(albumId)) state.albumRevision += 1;
    }

    if (!state.processing) this.schedule(chatId, state);
    return { accepted: true, stopped: false, completion };
  }

  settleMessage(message, value, error = null) {
    const delivery = message?._delivery;
    if (!delivery || delivery.settled) return;
    delivery.settled = true;
    if (error) delivery.reject(error);
    else delivery.resolve(value);
  }

  settleBatch(batch, value, error = null) {
    for (const message of batch) this.settleMessage(message, value, error);
  }

  schedule(chatId, state) {
    if (state.timer) clearTimeout(state.timer);
    if (!state.pending.length) return;

    const now = Date.now();
    const timing = this.timingFor(chatId, state);
    const senderCount = new Set(state.pending.map((message) => message.senderId)).size;
    let deadline;

    if (state.pending.length === 1) {
      deadline = state.firstPendingAt + timing.singleMessageMs;
    } else if (senderCount === 1) {
      deadline = Math.min(
        state.firstPendingAt + timing.sameSenderMaxMs,
        now + timing.sameSenderIdleMs,
      );
    } else {
      deadline = Math.min(
        state.firstPendingAt + timing.multiSenderMaxMs,
        now + timing.multiSenderIdleMs,
      );
    }

    // 故障熔断不再丢 bot 消息：只是纯 bot 的一批要等熔断期过去再处理，
    // 期间谁说了什么都留着，人类消息进来则照常立即处理。
    if (now < state.botPausedUntil && state.pending.every((message) => message.senderIsBot)) {
      deadline = Math.max(deadline, state.botPausedUntil);
    }

    if (this.albumHold) {
      deadline = Math.max(deadline, this.albumHold.holdUntil(chatId, albumIdsOf(state.pending)));
    }

    // 额度已满的前缀可立即取走，余下的相册成员继续等齐。
    if (this.batchSize && this.batchSize(state.pending) < state.pending.length) deadline = now;
    state.timer = setTimeout(() => {
      state.timer = null;
      this.flush(chatId).catch((error) => this.log(`群聊批处理崩溃 chat=${redactTelegramId(chatId)}: ${diagnosticError(error)}`));
    }, Math.max(0, deadline - now));
  }

  async flush(chatId) {
    const state = this.getState(chatId);
    if (state.processing || !state.pending.length || state.muted) return;

    state.processing = true;
    let carry = [];
    let superseding = false;
    let activeBatch = [];

    try {
      while (!state.muted && (carry.length || state.pending.length)) {
        // 前一批刚发完、下一批里有相册还没到齐：先退出，交给 schedule 按相册等待再开批。
        const count = this.batchSize?.(state.pending) ?? state.pending.length;
        if (count === state.pending.length && !carry.length && this.albumHold
          && this.albumHold.holdUntil(chatId, albumIdsOf(state.pending)) > Date.now()) break;
        const batch = [...carry, ...state.pending.splice(0, count)];
        state.activeAlbums = albumIdsOf(batch);
        if (this.albumHold) {
          this.albumHold.forget(chatId, state.activeAlbums.difference(albumIdsOf(state.pending)));
        }
        activeBatch = batch;
        carry = [];
        state.firstPendingAt = state.pending[0]?.receivedAt ?? 0;
        // 超龄降级：每轮组批时统一重算（不是只加不减——supersede 开启时同一
        // 消息对象会随 carry 进入多轮，标记必须按当轮时间重新判定）。全部超龄
        // 时保底最新一条仍是回复目标，否则回复目标区为空、下游协议没有可引用
        // 的 messageId。
        if (this.contextDemotionMs > 0 && batch.length) {
          const cutoff = Date.now() - this.contextDemotionMs;
          for (const message of batch) message.contextOnly = message.receivedAt < cutoff;
          if (batch.every((message) => message.contextOnly)) {
            batch[batch.length - 1].contextOnly = false;
          }
          const demoted = batch.filter((message) => message.contextOnly).length;
          if (demoted) this.log(`超龄降级 chat=${redactTelegramId(chatId)}：${demoted}/${batch.length} 条转前情背景（免答）`);
        }
        const stopAtGeneration = state.stopRevision;
        const revisionAtGeneration = state.revision;
        const importantAtGeneration = state.importantRevision;
        const albumAtGeneration = state.albumRevision;
        const startedAt = Date.now();

        let replies;
        try {
          // 纯重放批不再消耗唤醒次数；合入新的 bot 消息仍按一批计数。
          const replay = batch.every(message => message.replay === true);
          replies = await this.generateReplies(batch, { superseding, replay });
        } catch (error) {
          if (state.stopRevision !== stopAtGeneration) {
            this.log(`群聊生成失败 chat=${redactTelegramId(chatId)}: 静默指令取消草稿`);
            this.settleBatch(batch, { suppressed: true, reason: 'muted-during-generation' });
            activeBatch = [];
            continue;
          }
          // durable 前序还没结束属于排队等待，不是模型故障。仍向调用方退回
          // 原错误让 durable paused/retry 接管，但不能为此禁掉五分钟 bot 消息。
          if (error?.code === 'GROUP_ORDER_BLOCKED') {
            this.log(`群聊批次等待前序 chat=${redactTelegramId(chatId)}: ${diagnosticError(error)}`);
            this.settleBatch(batch, null, error);
            activeBatch = [];
            superseding = false;
            continue;
          }
          state.botPausedUntil = Date.now() + 60 * 1000;
          const overCapacity = this.waitForBatchSettlement && error?.manualRetryOnly
            && error.code === runtimeName('inputCapacityError');
          if (overCapacity) {
            // 收件运行时处理 completion 的拒绝。等整批落账再检查下一批顺序。
            this.settleBatch(batch, null, error);
            activeBatch = [];
            await this.waitForBatchSettlement(batch);
          }
          const exhausted = groupGenerationFailure(error);
          const containsHuman = batch.some((message) => !message.senderIsBot);
          if (this.notifyFailure && (exhausted || (containsHuman && Date.now() - state.lastFailureNoticeAt > 5 * 60 * 1000))) {
            if (!exhausted) state.lastFailureNoticeAt = Date.now();
            const notify = async () => {
              try {
                await this.notifyFailure(chatId, error, batch);
              } catch (noticeError) {
                this.log(`故障私聊通知失败 chat=${redactTelegramId(chatId)}: ${diagnosticError(noticeError)}`);
              }
            };
            if (overCapacity) void notify();
            else await notify();
          }
          this.log(`群聊生成失败 chat=${redactTelegramId(chatId)}: ${exhausted || diagnosticError(error)}`);
          if (!overCapacity) this.settleBatch(batch, null, error);
          activeBatch = [];
          superseding = false;
          continue;
        }

        if (state.stopRevision !== stopAtGeneration) {
          this.log(`静默指令取消草稿 chat=${redactTelegramId(chatId)}`);
          this.settleBatch(batch, { suppressed: true, reason: 'muted-during-generation' });
          activeBatch = [];
          continue;
        }

        // 草稿防抖：普通 bot 刷屏不再作废草稿；只有重要消息（人类/点名）或
        // 不重要消息攒到阈值（语境大变）才推翻重写。
        const unimportantDrift = (state.revision - revisionAtGeneration)
          - (state.importantRevision - importantAtGeneration);
        const supersededByImportant = state.importantRevision !== importantAtGeneration;
        const supersededByDrift = this.unimportantSupersedeThreshold > 0
          && unimportantDrift >= this.unimportantSupersedeThreshold;

        if (supersededByImportant || supersededByDrift) {
          carry = [...batch, ...state.pending];
          state.pending = [];
          state.firstPendingAt = 0;
          superseding = true;
          this.log(
            `新语境取消旧草稿 chat=${redactTelegramId(chatId)} revision=${revisionAtGeneration}->${state.revision}`
            + ` 原因=${supersededByImportant ? '重要消息' : `低重要漂移x${unimportantDrift}`}`,
          );
          continue;
        }

        if (state.albumRevision !== albumAtGeneration) {
          // 放回 pending 而不是立刻重跑：同组后面可能还有图在下载，交给 schedule 等齐。
          state.pending = [...batch, ...state.pending];
          state.firstPendingAt = Math.min(...state.pending.map((message) => Number(message.receivedAt) || Date.now()));
          activeBatch = [];
          superseding = false;
          this.log(`相册后续图片到达，旧草稿作废 chat=${redactTelegramId(chatId)} messages=${state.pending.length}`);
          break;
        }

        const shouldSend = () => !state.muted && state.importantRevision === importantAtGeneration;
        let fullySent = true;
        let sentReplyCount = 0;
        // 沉默+react：replies 为空但带 _react 时，给最后一条消息贴表情
        if (!replies.length && replies._react && shouldSend() && this.onReact) {
          const lastMsg = batch[batch.length - 1];
          if (lastMsg?.messageId) {
            try { await this.onReact(chatId, lastMsg.messageId, replies._react); }
            catch (e) { this.log(`react 失败 chat=${redactTelegramId(chatId)}: ${diagnosticError(e)}`); }
          }
        }
        for (const [replyIndex, reply] of replies.entries()) {
          if (!shouldSend()) break;
          const sent = await this.sendReply(chatId, reply, batch, shouldSend, { replyIndex });
          if (sent === false) {
            if (shouldSend()) {
              throw new Error(`sendReply returned false without a superseding message chat=${redactTelegramId(chatId)}`);
            }
            fullySent = false;
            break;
          }
          sentReplyCount += 1;
        }

        if (state.stopRevision !== stopAtGeneration) {
          this.log(`静默指令取消草稿 chat=${redactTelegramId(chatId)}`);
          this.settleBatch(batch, { suppressed: true, reason: 'muted-during-send', sentReplyCount });
          activeBatch = [];
          superseding = false;
          continue;
        }
        if (!fullySent || !shouldSend()) {
          carry = [...batch, ...state.pending];
          state.pending = [];
          state.firstPendingAt = 0;
          superseding = true;
          this.log(`发送阶段语境变化，重排批次 chat=${redactTelegramId(chatId)}`);
          continue;
        }

        if (this.onBatchComplete) await this.onBatchComplete(chatId, batch, replies);
        this.settleBatch(batch, { sent: true, replyCount: replies.length });
        activeBatch = [];

        this.log(
          `群聊批次完成 chat=${redactTelegramId(chatId)} messages=${batch.length} replies=${replies.length} elapsed_ms=${Date.now() - startedAt}`,
        );
        superseding = false;
      }
    } catch (error) {
      if (activeBatch.length) {
        markOutboundLogged(error);
        this.log(`群聊出站失败 chat=${redactTelegramId(chatId)} messages=${activeBatch.length}`);
      }
      this.settleBatch(activeBatch, null, error);
      throw error;
    } finally {
      state.processing = false;
      state.activeAlbums = new Set();
      if (state.pending.length && !state.muted) this.schedule(chatId, state);
    }
  }

  async waitForIdle(chatId, timeoutMs = 10000) {
    const startedAt = Date.now();
    for (;;) {
      const state = this.getState(chatId);
      if (!state.processing && !state.pending.length && !state.timer) return;
      if (Date.now() - startedAt > timeoutMs) throw new Error('group batcher idle timeout');
      await sleep(20);
    }
  }
}

module.exports = {
  DEFAULT_TIMING,
  GroupConversationBatcher,
  PriorityTaskQueue,
  isNonConversationalBotMessage,
  isStopInstruction,
  parseBatchReplies,
};

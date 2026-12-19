// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');
const { agentCommand } = require('../../core/contracts/runtime-identity.cjs');

const fs = require('node:fs');
const path = require('node:path');
const { redactSensitiveText } = require('../../safety/safety.cjs');
const { getTelegramMessageText } = require('../../channels/telegram/media/image-utils.cjs');
const { createDeliveryReviewReceipts, isHeartbeatGroupOpen, loadDeliveryReviewArtifact } = require('./bridge-heartbeat-runtime.cjs');
const { createHeldGroupOfferLedger } = require('./held-group-offer-ledger.cjs');
const { createHeldGroupRecheck } = require('./held-group-recheck.cjs');

function createBridgeDeliveryReview({ directory, inbox, config, DYNAMIC_GROUPS_FILE, PRIVATE_USERS, getEngine, isDraining,
  maintenanceTimer, scheduleSnapshot, heartbeatBridgeJournal, sendMessage, tg, splitTelegramText, sendPublicationDocument,
  groupWitness = null, isGroupMuted = () => false, clock = Date.now }) {
  let deliveryReviewCommand = null;
  function isDeliveryRecoveryUpdate(update) {
    const msg = update?.message;
    return require('../../safety/delivery-review-command').isDeliveryReviewRequest({
      text: getTelegramMessageText(msg), chatId: msg?.chat?.id, senderId: msg?.from?.id,
      isPrivate: msg?.chat?.type === 'private', senderIsBot: Boolean(msg?.from?.is_bot),
    }, PRIVATE_USERS);
  }
  // 普通私聊的冻结分片没有发布编号，只从收件账读取，不能走发布账的补发和销账。
  function inboxReviews(owner) {
    if (!inbox.inventory) return [];
    const rows = inbox.inventory({ states: 'operator-paused', previewChars: 0 });
    return rows.filter(row => PRIVATE_USERS.has(row.chatId) && (!owner || row.chatId === String(owner))
      && !row.publicationEffectId && !row.failureMetadata?.publicationEffectId
      && inbox.getOperationResult(`private-chunks:${row.updateId}`))
      .map(({ updateId }) => ({
        key: `inbox-${updateId}`, updateId, recipient: '普通私聊', at: null, text: null, parts: [],
        opening: `收件账待人工核对（只读）：/${agentCommand('delivery')} inbox ${updateId}`,
      }));
  }

  function publicationUnavailable() {
    return inbox.heartbeatPublicationUnavailable || (!inbox.heartbeatPublicationReady
      && (config.heartbeatEnabled === true || !inbox.inventory || inbox.heartbeatPublicationLegacyPending));
  }

  function inboxReply(chatId, args, command) {
    const detail = args[0] === 'inbox';
    if (args.length && !detail) return null;
    const rows = inboxReviews(chatId);
    if (detail) {
      const row = args.length === 2 && rows.find(item => String(item.updateId) === args[1]);
      if (!row) return '未找到该私聊待核项，请重新查看清单。';
      const { chunks } = inbox.getOperationResult(`private-chunks:${row.updateId}`).result;
      const text = chunks.map(chunk => chunk.text).join('\n\n');
      return `只读核对 · 更新号 ${row.updateId}，以下是冻结原稿，送达情况请对照聊天记录，不会自动重发。\n${redactSensitiveText(text)}`;
    }
    if (!rows.length && (command || publicationUnavailable())) return null;
    const warning = publicationUnavailable() ? '发布账本目前不可读，仅列收件账。\n' : '';
    const list = rows.map(row => row.opening).join('\n');
    const note = command ? '\n下一条是发布账清单，与收件账分开计数。' : '';
    return warning + `收件账待人工核对 ${rows.length} 份（只读）。` + list + note;
  }

  async function handleDeliveryReviewCommand(rawText, chatId, fromId, isPrivate, msg, updateId) {
    if (!require('../../safety/delivery-review-command').isDeliveryReviewRequest({
      text: rawText, chatId, senderId: fromId, isPrivate, senderIsBot: Boolean(msg.from?.is_bot),
    }, PRIVATE_USERS)) return false;
    const command = getDeliveryReviewCommand();
    const args = String(rawText).trim().split(/\s+/).slice(1);
    let reply;
    try { reply = inboxReply(chatId, args, command); }
    catch (error) {
      console.error(`[delivery-review] 收件账读取失败：${diagnosticError(error)}`);
      reply = '收件账目前不可读，原稿与记录保留。';
    }
    if (reply) {
      await sendMessage(chatId, reply);
      if (!command || args.length) return true;
    }
    if (!command) {
      await sendMessage(chatId, publicationUnavailable() ? '原始投递账本目前不可读，不能猜着处置；原稿与记录保留。'
        : '发布账未启用。普通私聊只能按清单核对，不能补发或销账。');
      return true;
    }
    try {
      return await command({ text: rawText, chatId, senderId: fromId, isPrivate,
        senderIsBot: Boolean(msg.from?.is_bot), commandId: updateId });
    } finally { void scheduleSnapshot(); }
  }

  // 投递管理命令按钮。callback 走 poll 循环的轻量路径，不进 durable inbox，
  // 所以私聊被一封卡住的信挡着时照样能按。返回 false = 不是这类按钮。
  async function handleDeliveryReviewCallback(cbq, updateId) {
    const data = String(cbq?.data || '');
    if (!data.startsWith('dr|')) return false;
    const answer = (text, alert = false) => tg('answerCallbackQuery', {
      callback_query_id: cbq.id, text: text || undefined, show_alert: alert,
    }).catch(() => console.error('[delivery-review] 按钮反馈发送失败'));
    const command = getDeliveryReviewCommand();
    if (!command) { await answer('原始投递账本目前不可读，不能猜着处置；原稿与记录保留。', true); return true; }
    try {
      return await command.callback({ data, chatId: cbq.message?.chat?.id, senderId: String(cbq.from?.id || ''),
        isPrivate: cbq.message?.chat?.type === 'private', senderIsBot: Boolean(cbq.from?.is_bot),
        commandId: updateId, messageId: cbq.message?.message_id, answer });
    } finally { void scheduleSnapshot(); }
  }

  function archiveHeldUpdatesForEffect(effectId, reason = 'delivery-review-settled') {
    if (!effectId || typeof inbox.archiveTerminal !== 'function') return 0;
    const rows = typeof inbox.inventory === 'function'
      ? inbox.inventory({ states: 'operator-paused', previewChars: 0 })
      : [...(inbox.states?.headers ? inbox.states.headers(['done']) : [])]
        .filter((e) => e?.state === 'operator-paused')
        .map((e) => inbox.getState?.(e.updateId) || e);
    let archived = 0;
    for (const entry of rows) {
      if (entry?.state !== 'operator-paused') continue;
      const eff = entry.publicationEffectId || entry.failureMetadata?.publicationEffectId;
      if (eff !== effectId) continue;
      try {
        inbox.archiveTerminal(entry.updateId, reason);
        archived += 1;
      } catch (error) {
        console.error(`[delivery-review] 归档挂起更新失败 update=${entry.updateId}: ${diagnosticError(error)}`);
      }
    }
    return archived;
  }

  function getDeliveryReviewCommand() {
    if (!inbox.heartbeatPublicationReady || inbox.heartbeatPublicationUnavailable) return null;
    if (!deliveryReviewCommand) {
      const receipts = createDeliveryReviewReceipts(inbox, heartbeatBridgeJournal);
      const owner = [...PRIVATE_USERS][0];
      const context = { source: 'telegram', trustZone: 'dm', senderId: owner, chatId: owner, senderIsBot: false };
      const check = (claim, attempt) => {
        if (attempt?.by === 'bridge' && (isGroupMuted(claim.chatId)
          || require('../../core/durable/group-stop').stoppedTurn(inbox, claim.effect.turnId, claim.chatId))) return 'held_group_muted';
        if (String(claim.chatId).startsWith('-')
          && !isHeartbeatGroupOpen(config, DYNAMIC_GROUPS_FILE, claim.chatId)) return 'held_group_closed';
        if (claim.effect.source === 'heartbeat') {
          try { fs.lstatSync(claim.offFile); return 'held_emergency_off'; }
          catch (error) { if (error.code !== 'ENOENT') return 'emergency_off_unavailable'; }
        }
        return null;
      };
      deliveryReviewCommand = require('../../safety/delivery-review-command').createDeliveryReviewCommand({
        ownerIds: [...PRIVATE_USERS], receipts,
        onEffectSettled: (effectId, reason) => archiveHeldUpdatesForEffect(effectId, reason),
        request: (op, payload) => getEngine().heartbeatRequest(op, payload, context),
        splitText: splitTelegramText, normalizeText: redactSensitiveText, clock,
        sendReply: (id, text) => sendMessage(id, text), check,
        sendButtons: (id, text, rows) => tg('sendMessage', {
          chat_id: id, text: redactSensitiveText(text), reply_markup: { inline_keyboard: rows } }),
        clearButtons: (id, messageId) => (messageId ? tg('editMessageReplyMarkup', {
          chat_id: id, message_id: messageId, reply_markup: { inline_keyboard: [] } }).catch(() => {}) : null),
        sendPart: async (claim, part, tracker, attempt) => {
          const shouldSend = () => !check(claim, attempt);
          if (part.artifact) {
            const artifact = loadDeliveryReviewArtifact(claim, part.artifact);
            return sendPublicationDocument(claim.chatId, artifact, { tracker, shouldSend });
          }
          return sendMessage(claim.chatId, part.text, part.replyToMessageId, {
            trackDelivery: false, replyTargetIsHuman: part.replyTargetIsHuman,
            shouldSend, publicationTracker: () => tracker });
        },
      });
    }
    return deliveryReviewCommand;
  }

  // 私聊回复（含心跳和前台回话）无法确认送达时，主动推送原稿和补发按钮。
  // 仅提示卡片按以下间隔退避到 5 秒、30 秒、1、2、5 分钟，随后每 5 分钟一次，上限一天。
  // 重启后再提示一天内仍未确认的私信。
  const offeredUnconfirmedDm = new Set();
  const MAX_OFFERED_DM_TRACKED = 2000;
  function rememberOffered(effectId) {
    if (offeredUnconfirmedDm.has(effectId)) return;
    if (offeredUnconfirmedDm.size >= MAX_OFFERED_DM_TRACKED) {
      const oldest = offeredUnconfirmedDm.values().next().value;
      if (oldest !== undefined) offeredUnconfirmedDm.delete(oldest);
    }
    offeredUnconfirmedDm.add(effectId);
  }
  const DM_OFFER_BACKOFF_MS = [5_000, 30_000, 60_000, 120_000, 300_000];
  const DM_OFFER_MAX_ATTEMPTS = DM_OFFER_BACKOFF_MS.length + 24 * 12;
  const OFFER_WINDOW_MS = 24 * 3600_000;
  const DM_NOTICE = { tag: 'dm-unconfirmed', shown: '已把没确认送到的私信原稿推给她' };
  const GROUP_NOTICE = { tag: 'group-held-offer', shown: '已把扣住的群回复原稿推给她' };
  // 同一封在一个进程里只推一次。推送只发主人私聊，补发与否由主人按按钮决定，这里从不替主人补。
  function scheduleOwnerOffer(effectId, ownerChatId, notice) {
    rememberOffered(effectId);
    const attempt = (n) => maintenanceTimer(() => {
      return Promise.resolve().then(() => {
        const command = getDeliveryReviewCommand();
        if (!command) throw new Error('送达复核还没就绪');
        return command.show(String(ownerChatId), effectId);
      })
        .then(() => console.log(`[${notice.tag}] ${notice.shown} effect=${String(effectId).slice(0, 48)} attempt=${n}`))
        .catch(error => {
          const again = n < DM_OFFER_MAX_ATTEMPTS;
          console.error(`[${notice.tag}] 推送原稿失败（第 ${n} 次）：${diagnosticError(error)}${again ? '，稍后再试' : `，不再推，原稿还在 /${agentCommand('delivery')} 里`}`);
          if (again) attempt(n + 1);
        })
        .finally(() => { void scheduleSnapshot(); });
    }, DM_OFFER_BACKOFF_MS[Math.min(n - 1, DM_OFFER_BACKOFF_MS.length - 1)]).unref?.();
    attempt(1);
  }
  function offerUnconfirmedDm(effectId, chatId) {
    if (isDraining() || !effectId || !PRIVATE_USERS.has(String(chatId)) || offeredUnconfirmedDm.has(effectId)) return;
    scheduleOwnerOffer(effectId, chatId, DM_NOTICE);
  }

  // 群回复送达说不清、整批被扣住（operator-paused）时，桥先自己核实（最多约 30 秒，见 held-group-recheck.cjs）：
  // 有证据证明那条没进群，就原样补发一次，不打扰主人；核实不了、或补发又说不清，再把原稿和「补发」「已经收到了」
  // 推到主人私聊，群里不发任何东西。所以卡片最多比扣下晚约 35 秒。
  // 扣下那一刻先记账，正在停机也照记，重启后从账上补推卡片（不再自己核实）；账上没有的（上线前扣下的旧件）不自动推。
  const heldGroupOffers = createHeldGroupOfferLedger({ directory, clock, log: line => console.error(line) });
  const heldGroupRecheck = groupWitness ? createHeldGroupRecheck({ witness: groupWitness,
    getCommand: getDeliveryReviewCommand, isDraining, clock }) : null;
  const short = effectId => String(effectId).slice(0, 48);
  function offerHeldGroupReply(effectId, groupChatId) {
    if (typeof effectId !== 'string' || !effectId) return null;
    try { heldGroupOffers.record(effectId, groupChatId); }
    catch (error) { console.error(`[group-held-offer] 记账失败，这次照推，重启后不会补推：${diagnosticError(error)}`); }
    if (isDraining() || offeredUnconfirmedDm.has(effectId)) return null;
    const owner = [...PRIVATE_USERS][0];
    if (!heldGroupRecheck) { scheduleOwnerOffer(effectId, owner, GROUP_NOTICE); return null; }
    rememberOffered(effectId);
    const heldAt = clock();
    return heldGroupRecheck.recheck(effectId, groupChatId, heldAt)
      .catch(error => ({ outcome: 'unverified', reason: diagnosticError(error) }))
      .then(result => {
        const why = result.evidence ? ` evidence=${result.evidence.kind}:${result.evidence.detail}` : '';
        console.log(`[group-held-recheck] effect=${short(effectId)} outcome=${result.outcome}${result.reason ? ` reason=${result.reason}` : ''}${why}`);
        if (result.outcome === 'resent' || result.outcome === 'settled') {
          archiveHeldUpdatesForEffect(effectId, `held-group-recheck-${result.outcome}`);
          return result;
        }
        // 停机中不推：账上记着，重启后补推卡片。
        if (!isDraining()) scheduleOwnerOffer(effectId, owner, GROUP_NOTICE);
        return result;
      })
      .finally(() => { try { void scheduleSnapshot(); } catch (_) { /* 快照写不了只影响记忆服务那一栏 */ } });
  }

  maintenanceTimer(() => {
    return Promise.resolve().then(async () => {
      const command = getDeliveryReviewCommand();
      if (typeof command?.visibleEffects !== 'function') return;
      const owner = [...PRIVATE_USERS][0];
      const since = clock() - OFFER_WINDOW_MS;
      const visible = await command.visibleEffects();
      for (const effect of visible) {
        const at = Number(effect.attemptedAt ?? effect.resultAt ?? effect.committedAt ?? 0);
        // 等主回复的独立信只在清单里说明依赖，不额外推一张此刻无法操作的卡片。
        if (effect.status !== 'dependency_wait' && effect.chatRef === 'owner_dm' && at >= since) {
          offerUnconfirmedDm(effect.effectId, owner);
        }
      }
      // 群扣件只认推送账：一天内扣下、清单里仍待核对（没补发成功、也没点过「已经收到了」）的才再推一次。
      const pending = new Set(visible.map(effect => effect.effectId));
      for (const held of heldGroupOffers.recent(OFFER_WINDOW_MS)) {
        if (pending.has(held.effectId) && !isDraining() && !offeredUnconfirmedDm.has(held.effectId)) {
          scheduleOwnerOffer(held.effectId, owner, GROUP_NOTICE);
        }
      }
    }).catch(error => console.error(`[dm-unconfirmed] 启动补推没做成：${diagnosticError(error)}`));
  }, 45_000).unref?.();

  // 记忆服务角色窗口的「没送出去的信」读这份快照（适配器以角色身份只读）。
  // 启动后、每两分钟、每次按钮/命令处理完各写一次；写失败只记日志，不影响收发。
  const DELIVERY_SNAPSHOT_FILE = path.join(directory, '.delivery-review-snapshot.json');
  let deliverySnapshotRunning = false;
  async function writeDeliveryReviewSnapshot() {
    if (deliverySnapshotRunning) return;
    deliverySnapshotRunning = true;
    try {
      const command = getDeliveryReviewCommand();
      let payload = { generatedAt: clock(), count: 0, items: [] };
      if (publicationUnavailable()) payload.unavailable = 'ledger_unavailable';
      try {
        if (command) payload = await command.snapshot();
      } catch (error) {
        payload.unavailable = 'ledger_unavailable';
        console.error(`[delivery-snapshot] 发布账读取失败：${diagnosticError(error)}`);
      }
      try {
        const rows = inboxReviews();
        if (rows.length) {
          payload.items = payload.items.concat(rows);
          payload.count = payload.items.length;
          payload.inboxCount = rows.length;
        }
      } catch (error) {
        payload.unavailable = 'ledger_unavailable';
        console.error(`[delivery-snapshot] 收件账读取失败：${diagnosticError(error)}`);
      }
      const tmp = `${DELIVERY_SNAPSHOT_FILE}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
      fs.renameSync(tmp, DELIVERY_SNAPSHOT_FILE);
    } catch (error) {
      console.error(`[delivery-snapshot] ${diagnosticError(error)}`);
    } finally {
      deliverySnapshotRunning = false;
    }
  }
  maintenanceTimer(() => scheduleSnapshot(), 15_000).unref?.();
  maintenanceTimer(() => scheduleSnapshot(), 120_000, true).unref?.();
  return { isDeliveryRecoveryUpdate, handleDeliveryReviewCommand, handleDeliveryReviewCallback, offerUnconfirmedDm,
    offerHeldGroupReply, writeDeliveryReviewSnapshot };
}

module.exports = { createBridgeDeliveryReview };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');
const { deployRoot } = require('../../core/config/deploy-root.js');
const fs = require('node:fs');
const path = require('node:path');
const { getTelegramMessageText } = require('../../channels/telegram/media/image-utils.cjs');

// directory：心跳收发账本（.heartbeat-bridge）所在的部署根；缺省向 deploy-root.js 要，和桥交给其他工厂的是同一个目录。
function createBridgeHeartbeat({ inbox, engine, getIdentity, PRIVATE_USERS, maintenanceTimer, offerUnconfirmedDm, config, DYNAMIC_GROUPS_FILE,
  groupWitness, publicationGroupGuards, isGroupMuted = () => false, sendMessage, sendPublicationDocument, splitTelegramText, resetHeartbeatBotRun,
  directory = deployRoot() }) {
  let heartbeatBridgeStore = null;
  function heartbeatBridgeJournal() {
    if (!heartbeatBridgeStore) heartbeatBridgeStore = new (require('../../heartbeat/core/heartbeat-store').HeartbeatStore)({
      directory: path.join(directory, '.heartbeat-bridge') });
    return heartbeatBridgeStore;
  }

  const heartbeatOwnerDrain = require('../../heartbeat/policy/heartbeat-ingress').createHeartbeatOwnerDrain({
    readObservations: () => {
      require('../../heartbeat/policy/heartbeat-ingress').initializeHeartbeatActivitySource({ inbox, store: heartbeatBridgeJournal,
        onError: code => console.error(`[heartbeat-ingress] ${code}`) });
      return inbox.heartbeatActivities.values();
    },
    request: (op, payload, context) => engine.heartbeatRequest(op, payload, context),
    onError: code => console.error(`[heartbeat-ingress] ${code}`) });

  // 每条真实入站消息都报给引擎，由冲击表计算九维变化。
  // 尽力而为：不进 durable inbox、不挡 offset；engine 侧按聊天×维度冷却并幂等。
  // 只认结构化回复、提及和正文点名角色。临时昵称不能作为定向回应的依据。
  function observeHeartbeatMessage(upd) {
    const msg = upd.message;
    if (!msg?.from || !msg.chat || !Number.isSafeInteger(upd.update_id)) return;
    const text = String(getTelegramMessageText(msg) || '');
    const isPrivate = msg.chat.type === 'private';
    const addressed = require('../../heartbeat/policy/heartbeat-ingress').heartbeatAddressed(msg, ...getIdentity());
    if (!text.trim() && !addressed) return;
    const payload = { updateId: upd.update_id, chatId: String(msg.chat.id), messageId: msg.message_id,
      senderId: String(msg.from.id), senderIsBot: Boolean(msg.from.is_bot), text: text.slice(0, 4000), addressed,
      observedAt: inbox.heartbeatActivities.get(upd.update_id)?.observedAt ?? Date.now(),
      senderName: [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ') || msg.from.username || '' };
    const context = { source: 'telegram', trustZone: isPrivate ? 'dm' : 'external_group', chatId: payload.chatId,
      senderId: payload.senderId, senderIsBot: payload.senderIsBot, causalIds: [upd.update_id] };
    return Promise.resolve().then(() => engine.heartbeatRequest('heartbeat_observe_message', payload, context))
      .catch(error => console.error(`[heartbeat-impulse] ${diagnosticError(error)}`));
  }

  let heartbeatBridgeOutbox = null;
  function heartbeatActivityRevision() {
    const roster = require('../policy/heartbeat-roster.js');
    const activityChats = new Set([...PRIVATE_USERS, ...roster.activityGroups.map(ref => roster.hostRegistry[ref])].map(String));
    let count = 0;
    for (const { chatId } of inbox.heartbeatActivities.values()) if (activityChats.has(chatId)) count += 1;
    return count;
  }
  async function heartbeatForegroundOutbox(plan) {
    const owner = [...PRIVATE_USERS][0];
    const context = { source: 'telegram', trustZone: 'dm', senderId: owner, chatId: owner, senderIsBot: false };
    const store = await require('../../heartbeat/publication/heartbeat-publication-preflight').prepareForegroundPublicationStore({
      inbox, legacyStore: heartbeatBridgeJournal, plan, legacyDirectory: `${directory}/.heartbeat-bridge`,
      request: (op, payload) => engine.heartbeatRequest(op, payload, context) });
    return heartbeatOutbox(store);
  }
  // 每三秒检查可投递的心跳信，避免等待三十秒长轮询。引擎重启导致短暂查询失败时，每分钟最多记一行。
  function startHeartbeatOutboxPeek() {
    let peekErrorAt = 0;
    maintenanceTimer(async () => {
      try { await heartbeatOutbox().pumpIfPending(); } catch (error) {
        if (Date.now() - peekErrorAt > 60000) console.error(`[heartbeat-outbox] 看一眼没成：${error.code || error.name}`);
        peekErrorAt = Date.now();
      }
    }, 3000, true).unref?.();
  }
  function heartbeatOutbox(preparedStore = null) {
    if (inbox.heartbeatPublicationLegacyPending) {
      const recoveryStore = preparedStore || new (require('../../heartbeat/publication/heartbeat-inbox-publication').InboxPublicationStore)({ inbox, legacyStore: heartbeatBridgeJournal });
      require('../../heartbeat/publication/heartbeat-legacy-recovery').recoverPublicationLegacy(recoveryStore, `${directory}/.heartbeat-bridge`);
    }
    if (!heartbeatBridgeOutbox) {
      const owner = [...PRIVATE_USERS][0];
      const context = { source: 'telegram', trustZone: 'dm', senderId: owner, chatId: owner, senderIsBot: false };
      const store = preparedStore || new (require('../../heartbeat/publication/heartbeat-inbox-publication').InboxPublicationStore)({ inbox, legacyStore: heartbeatBridgeJournal });
      const receipts = new (require('../../heartbeat/publication/heartbeat-bridge-receipts').HeartbeatBridgeReceipts)({ store, groupWitness });
      heartbeatBridgeOutbox = require('../../heartbeat/publication/heartbeat-outbox').createHeartbeatOutbox({ receipts,
        isStopped: turnId => require('../../core/durable/group-stop').stoppedTurn(inbox, turnId),
        activityRevision: heartbeatActivityRevision,
        request: (op, payload) => engine.heartbeatRequest(op, payload, context),
        // 心跳和前台回复共用发送入口。未确认送达的用户私信提供原稿与补发按钮。
        sendEffect: async (claim, receipts) => {
          const outcome = await sendHeartbeatEffect(claim, receipts);
          if ((outcome?.status === 'delivery_unknown' || (outcome?.status === 'failed' && !outcome.errorCode))
              && typeof offerUnconfirmedDm === 'function') offerUnconfirmedDm(claim.effect?.effectId, claim.chatId);
          return outcome;
        },
        resolveDeferredClaim: (plan, effect) => require('../../heartbeat/publication/heartbeat-deferred').resolveDeferredClaim(plan, effect,
          { config, baseDir: directory, dynamicFile: DYNAMIC_GROUPS_FILE, ownerChatId: owner }),
        onProjectionError: code => console.error(`[heartbeat-outbox] ${code}`) });
    }
    return heartbeatBridgeOutbox;
  }

  async function sendHeartbeatEffect(claim, receipts) {
    const { effect, chatId, offFile } = claim;
    const check = () => {
      // 同群独立信沿用该轮主回复的实时检查。复核后批次可能已清理，此时仍要看群静默。
      if (effect.source === 'foreground' && String(chatId).startsWith('-')
          && require('../../core/durable/group-stop.js').stoppedTurn(inbox, effect.turnId, chatId)) return 'batch_cancelled';
      const guardId = claim.sameChatPrimaryId || effect.effectId;
      if (publicationGroupGuards.has(guardId) && !publicationGroupGuards.get(guardId)?.()) return 'batch_cancelled';
      if (claim.sameChatPrimaryId && String(chatId).startsWith('-') && isGroupMuted(chatId)) return 'batch_cancelled';
      if (String(chatId).startsWith('-')) {
        if (!require('../../heartbeat/controller/heartbeat-runtime').effectiveGroupGate(config, DYNAMIC_GROUPS_FILE)(chatId)) return 'held_group_closed';
      }
      if (effect.source === 'heartbeat') {
        try { fs.lstatSync(offFile); return 'held_emergency_off'; }
        catch (error) { if (error.code !== 'ENOENT') return 'emergency_off_unavailable'; }
        // 让位中止推理，已准备好的普通心跳信仍然投递。
      }
      return null;
    };
    return require('../../heartbeat/publication/heartbeat-telegram').sendPublicationWithTelegram({ claim, receipts, sendMessage, sendDocument: sendPublicationDocument,
      splitText: splitTelegramText, check,
      onFirstAck: (message) => resetHeartbeatBotRun(String(chatId), message.message_id) });
  }
  return { heartbeatBridgeJournal, heartbeatOwnerDrain, observeHeartbeatMessage, heartbeatForegroundOutbox,
    startHeartbeatOutboxPeek, heartbeatOutbox };
}

// 投递复核有独立的回执读取器，沿用同一份收件箱和惰性旧账回调。
function createDeliveryReviewReceipts(inbox, legacyStore) {
  const { InboxPublicationStore } = require('../publication/heartbeat-inbox-publication');
  const store = new InboxPublicationStore({ inbox, legacyStore });
  return new (require('../publication/heartbeat-bridge-receipts').HeartbeatBridgeReceipts)({ store });
}

function loadDeliveryReviewArtifact(claim, ref) {
  return require('../publication/heartbeat-telegram').loadClaimArtifact(claim, ref);
}

function isHeartbeatGroupOpen(config, dynamicFile, chatId) {
  return require('./heartbeat-runtime').effectiveGroupGate(config, dynamicFile)(chatId);
}

function createBridgeExperienceNotifier({ directory, send, log }) {
  const { createExperienceNotifier, DEFAULT_FILE_NAME } = require('../experience/heartbeat-experience-notice');
  return createExperienceNotifier({ file: path.join(directory, DEFAULT_FILE_NAME), send, log });
}

function createHeartbeatExperienceDelivery({ directory, tg, privateUsers, redactSensitiveText, log }) {
  let experienceNotifier = null;  // 用到时才建（smoke 会把这一段源码单独拿去跑）
  return function notifyHeartbeatExperience(plan, where) {
    if (!plan?.heartbeatExperience) return Promise.resolve(false);
    experienceNotifier ||= createBridgeExperienceNotifier({
      directory,
      send: html => tg('sendMessage', { chat_id: [...privateUsers][0], text: html, parse_mode: 'HTML',
        link_preview_options: { is_disabled: true } }),
      log,
    });
    return experienceNotifier(plan, where, redactSensitiveText).catch(() => false);
  };
}

module.exports = {
  createBridgeHeartbeat, createDeliveryReviewReceipts,
  loadDeliveryReviewArtifact, isHeartbeatGroupOpen, createBridgeExperienceNotifier, createHeartbeatExperienceDelivery,
  // 收件箱装配取类时加载，仍由桥在构造收件箱时注入记录类型。
  get InboxHeartbeat() { return require('../publication/inbox-heartbeat.js').InboxHeartbeat; },
};

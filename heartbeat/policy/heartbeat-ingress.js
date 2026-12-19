// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 子串匹配会把项目名或其他机器人用户名误算成点名，进而提前关闭闹钟、结束追问和中止心跳。
// 先排除这些用户名，再匹配边界完整的角色名。
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');

function mentionsAgent(text) {
  const name = RegExp.escape(runtimeName('agentKey'));
  const exclusions = new RegExp(runtimeName('agentMentionExclusions'), 'g');
  return new RegExp(`(?<![a-z])${name}(?![a-z])`).test(text.replace(exclusions, ' '));
}
// Reply metadata remains meaningful even when a photo/sticker has no caption.
function heartbeatAddressed(message, botId = '', botUsername = '') {
  if (message?.chat?.type === 'private') return false;
  const text = String(message?.text || message?.caption || '').toLowerCase();
  return (String(botId) !== '' && String(message?.reply_to_message?.from?.id ?? '') === String(botId))
    || (botUsername !== '' && text.includes('@' + botUsername.toLowerCase())) || mentionsAgent(text);
}
// 主人改一条旧消息照样算主人在活动（心跳先别醒），但不算又回了他一句：
// 带上 edited，不标 addressed；关闹钟、结束持续跟进、让路都不认它。
function ownerPayload(update, message, observedAt, botId, botUsername) {
  const edited = !update.message && Boolean(update.edited_message);
  return { updateId: update.update_id, senderId: String(message.from.id), senderIsBot: false,
    chatId: String(message.chat.id), observedAt, ...(edited ? { edited: true } : {}),
    ...(!edited && heartbeatAddressed(message, botId, botUsername) ? { addressed: true, messageId: message.message_id } : {}) };
}

// Called by the one existing Telegram poller, before offset/gates/quiet/mention checks.
function stageHeartbeatOwnerUpdate({ update, ownerIds, store, clock = Date.now, botId = '', botUsername = '', observation = null }) {
  const message = update.message || update.edited_message;
  if (!message || message.from?.is_bot === true || !ownerIds.map(String).includes(String(message.from?.id))) {
    return { recorded: false };
  }
  if (!Number.isSafeInteger(update.update_id) || update.update_id < 0) throw new Error('heartbeat_ingress_update_id_invalid');
  store = typeof store === 'function' ? store() : store;
  const eventId = `bridge:heartbeat:owner:${update.update_id}`;
  const prior = store.get(eventId);
  const payload = prior?.payload ?? observation ?? ownerPayload(update, message, clock(), botId, botUsername);
  // Freeze the first observation before ordinary ingress can advance its offset.
  store.append('bridge_heartbeat_owner_activity', payload, { id: eventId, at: payload.observedAt });
  const context = { source: 'telegram', trustZone: message.chat.type === 'private' ? 'dm' : 'external_group',
    chatId: payload.chatId, senderId: payload.senderId, senderIsBot: false, causalIds: [payload.updateId] };
  return { recorded: true, observedAt: payload.observedAt, payload, context };
}

async function recordHeartbeatOwnerUpdate(options) {
  const staged = stageHeartbeatOwnerUpdate(options);
  return staged.recorded ? options.request('heartbeat_observe_owner', staged.payload, staged.context) : staged;
}

function initializeHeartbeatActivitySource({ inbox, store, onError = () => {} }) {
  if (!inbox.heartbeatActivityReady) {
    let seed = null;
    try {
      const journal = typeof store === 'function' ? store() : store;
      seed = journal.entries({ types: ['bridge_heartbeat_owner_activity'] }).map(record => {
        if (record.id !== `bridge:heartbeat:owner:${record.payload.updateId}` || record.payload.observedAt !== record.at) {
          throw new Error('heartbeat_activity_source_identity_invalid');
        }
        return record.payload;
      });
      inbox.validateHeartbeatActivity({ state: 'heartbeat-activity-source-ready', heartbeatActivities: seed });
    } catch (_) { seed = null; try { onError('heartbeat_owner_projection_unavailable'); } catch (_) {} }
    // Failure of the ordinary inbox itself retains its original stop-before-offset contract.
    if (seed !== null) inbox.initializeHeartbeatActivity(seed);
  }
}

function acceptHeartbeatOwnerUpdate({ update, ownerIds, inbox, store, clock = Date.now, onError = () => {}, botId = '', botUsername = '' }) {
  const message = update.message || update.edited_message;
  if (!message || message.from?.is_bot === true || !ownerIds.map(String).includes(String(message.from?.id))) return { recorded: false };
  if (!Number.isSafeInteger(update.update_id) || update.update_id < 0) throw new Error('heartbeat_ingress_update_id_invalid');
  const alreadyMigrated = inbox.heartbeatActivityReady === true;
  initializeHeartbeatActivitySource({ inbox, store, onError });
  const payload = inbox.heartbeatActivities.get(update.update_id) ?? ownerPayload(update, message, clock(), botId, botUsername);
  const accepted = update.message ? inbox.receive(update, { heartbeatActivity: payload })
    : (inbox.recordHeartbeatActivity(payload), null);
  // 已完成迁移的原生收件箱（启动/进线时已 heartbeatActivityReady=true）不再加载和双写旧 .heartbeat-bridge，
  // 避免把整份旧账本拖进 V8 堆常驻；仅在未迁移/当轮首次迁移过渡期保留兼容写入。
  if (!alreadyMigrated) {
    try { stageHeartbeatOwnerUpdate({ update, ownerIds, store, clock: () => payload.observedAt, botId, botUsername, observation: payload }); }
    catch (_) { try { onError('heartbeat_owner_projection_unavailable'); } catch (_) {} }
  }
  return { recorded: true, accepted, payload };
}

function createHeartbeatOwnerDrain({ store, readObservations = null, request, onError = () => {} }) {
  let draining = null;
  // 活动表只追加，引擎按原顺序逐条确认，已确认的总是一段前缀。记住长度和最后一条，每次只取后面的。
  let confirmed = 0, lastConfirmed = null;
  function unconfirmed(read) {
    const rows = [...Iterator.from(read()).drop(Math.max(0, confirmed - 1))];
    if (!confirmed || rows.shift()?.updateId === lastConfirmed) return rows;
    // 前缀对不上就从头再报一遍，引擎按更新编号去重。
    confirmed = 0;
    return [...read()];
  }
  function pump() {
    if (draining) return draining;
    draining = Promise.resolve().then(async () => {
      const payloads = unconfirmed(readObservations ?? (() => (typeof store === 'function' ? store() : store)
        .entries({ types: ['bridge_heartbeat_owner_activity'] }).map(record => record.payload)));
      for (const payload of payloads) {
        const context = { source: 'telegram', trustZone: String(payload.chatId) === String(payload.senderId) ? 'dm' : 'external_group',
          chatId: payload.chatId, senderId: payload.senderId, senderIsBot: false, causalIds: [payload.updateId] };
        const result = await request('heartbeat_observe_owner', payload, context);
        if (!result?.enabled || !result.recorded) throw new Error('heartbeat_owner_projection_unavailable');
        confirmed += 1;
        lastConfirmed = payload.updateId;
      }
    }).catch(() => { try { onError('heartbeat_owner_projection_unavailable'); } catch (_) {} })
      .finally(() => { draining = null; });
    return draining;
  }
  return { pump };
}

module.exports = { heartbeatAddressed, recordHeartbeatOwnerUpdate, stageHeartbeatOwnerUpdate, acceptHeartbeatOwnerUpdate, initializeHeartbeatActivitySource, createHeartbeatOwnerDrain };

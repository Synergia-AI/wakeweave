// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { engineAckRecords } = require('../contracts/inbox-engine-acks');

class InboxBatches {
  constructor(journal) {
    this.journal = journal;
    this.replaceRetained([], []);
  }

  replaceRetained(groups, albums) {
    this.groupBatches = new Map(groups.map(entry => [String(entry.batchId), entry]));
    this.groupBatchByUpdate = new Map(groups.flatMap(entry => entry.updateIds
      .map(id => [Number(id), String(entry.batchId)])));
    this.albumBatches = new Map(albums.map(entry => [String(entry.batchId), entry]));
    this.albumBatchByUpdate = new Map(albums.flatMap(entry => entry.updateIds
      .map(id => [Number(id), String(entry.batchId)])));
  }

  indexGroup(record) {
    this.groupBatches.set(String(record.batchId), record);
    for (const id of record.updateIds) this.groupBatchByUpdate.set(Number(id), String(record.batchId));
  }
  markGroupBatch(messages) {
    const updateIds = [...new Set(
      (messages || []).map((message) => Number(message.updateId)).filter(Number.isFinite),
    )].sort((a, b) => a - b);
    if (!updateIds.length) return null;
    const chatId = String(messages[0]?.chatId || 'unknown');
    const batchId = `${chatId}:${updateIds.join(',')}`;
    const existing = this.groupBatches.get(batchId);
    if (existing) return existing;
    for (const updateId of updateIds) {
      const priorBatchId = this.groupBatchByUpdate.get(updateId);
      if (priorBatchId && priorBatchId !== batchId) {
        throw new Error(`update ${updateId} 已属于 durable group-batch ${priorBatchId}，拒绝重组进 ${batchId}`);
      }
    }
    return this.journal.append({
      state: 'group-batch',
      batchId,
      chatId,
      updateIds,
      messages: (messages || []).map((message) => ({ ...message, _delivery: undefined })),
    });
  }

  groupBatchForUpdate(updateId) {
    const batchId = this.groupBatchByUpdate.get(Number(updateId));
    return batchId ? this.groupBatches.get(batchId) || null : null;
  }

  indexAlbumBatch(record, retained = record) {
    if (!record.batchId || !Array.isArray(record.updates) || !record.updates.length
        || !Array.isArray(record.updateIds) || record.updates.length !== record.updateIds.length
        || Number(record.primaryUpdateId) !== Number(record.updateIds[0])
        || !record.updateIds.every((id, index) => Number.isSafeInteger(id)
          && (index === 0 || id > record.updateIds[index - 1]))
        || !Array.isArray(record.causalIds) || record.causalIds.length !== 1
        || record.causalIds[0] !== record.primaryUpdateId
        || record.updates.some((update, index) => Number(update.update_id) !== Number(record.updateIds[index])
          || update.message?.chat?.type !== 'private'
          || String(update.message?.chat?.id) !== String(record.chatId)
          || !update.message?.media_group_id
          || String(update.message.media_group_id) !== String(record.updates[0].message.media_group_id)
          || String(update.message.message_thread_id ?? '') !== String(record.updates[0].message.message_thread_id ?? ''))
        || record.updateIds.some((id) => this.albumBatchByUpdate.has(id)
          && this.albumBatchByUpdate.get(id) !== String(record.batchId))) {
      throw new Error('album-batch membership 与原始 updates 不一致');
    }
    this.albumBatches.set(String(record.batchId), retained);
    for (const update of record.updates) {
      const id = Number(update.update_id);
      this.albumBatchByUpdate.set(id, String(record.batchId));
      this.journal.indexOriginal(id, update);
    }
  }

  indexAlbumDone(record) {
    const frozen = this.albumBatches.get(String(record.batchId));
    if (!frozen || JSON.stringify(record.updateIds) !== JSON.stringify(frozen.updateIds)) {
      throw new Error('album-done 与 frozen membership 不一致');
    }
    for (const id of record.updateIds.map(Number)) {
      this.journal.indexState(id, { state: 'done', at: record.at, updateId: id, update: this.journal.getOriginal(id), albumBatchId: record.batchId,
        ...(record.engineAcks?.[id]?.length ? { engineAcks: record.engineAcks[id] } : {}) });
      this.journal.finishInflight(id);
    }
  }

  markAlbumBatch(updates) {
    const sorted = [...updates].sort((left, right) => Number(left.update_id) - Number(right.update_id));
    const primary = sorted[0];
    const message = primary?.message;
    const updateIds = sorted.map((update) => Number(update.update_id));
    if (!message?.media_group_id || message.chat?.type !== 'private'
        || updateIds.some((id) => !Number.isSafeInteger(id)) || new Set(updateIds).size !== sorted.length
        || sorted.some((update) => update.message?.chat?.type !== 'private'
          || String(update.message?.chat?.id) !== String(message.chat.id)
          || String(update.message?.message_thread_id ?? '') !== String(message.message_thread_id ?? '')
          || String(update.message?.media_group_id) !== String(message.media_group_id))) {
      throw new Error('private album 缺合法同 chat/topic/media_group membership');
    }
    const batchId = `${message.chat.id}:album:${updateIds.join(',')}`;
    const existing = this.albumBatches.get(batchId);
    if (existing) return existing;
    if (updateIds.some((id) => this.albumBatchByUpdate.has(id))) throw new Error('private album update 已属于另一 frozen batch');
    // Freeze before dispatch. Keep the original primary causal identity for
    // compatibility with an already-committed primary turn; membership owns all ACKs.
    return this.journal.append({ state: 'album-batch', batchId, chatId: String(message.chat.id),
      primaryUpdateId: updateIds[0], causalIds: [updateIds[0]], updateIds,
      updates: JSON.parse(JSON.stringify(sorted)) });
  }

  // 用户趁上一条私聊还没答完又发来的几条消息，排到时合成一轮，避免逐条回复打断补充。
  // 冻结成员跟相册共用同一张表（压缩时整批保留、重放按原成员走），但记录名另起一个：旧版桥不认识这个名字，
  // 只会跳过，不会像碰到不认识的相册记录那样整份收件档读不起来；完成时也逐条写普通的 done，旧版照样认得。
  indexFollowUpBatch(record, retained = record) {
    const updates = Array.isArray(record.updates) ? record.updates : [];
    if (!record.batchId || !updates.length || !Array.isArray(record.updateIds) || updates.length !== record.updateIds.length
        || updates.length < 2 || Number(record.primaryUpdateId) !== Number(record.updateIds[0])
        || !record.updateIds.every((id, index) => Number.isSafeInteger(id) && (index === 0 || id > record.updateIds[index - 1]))
        || !Array.isArray(record.causalIds) || record.causalIds.length !== 1 || record.causalIds[0] !== record.primaryUpdateId
        || updates.some((update, index) => Number(update.update_id) !== Number(record.updateIds[index])
          || update.message?.chat?.type !== 'private' || String(update.message?.chat?.id) !== String(record.chatId)
          || update.message?.media_group_id
          || String(update.message?.message_thread_id ?? '') !== String(updates[0].message?.message_thread_id ?? ''))
        || record.updateIds.some((id) => this.albumBatchByUpdate.has(id) && this.albumBatchByUpdate.get(id) !== String(record.batchId))) {
      throw new Error('followup-batch membership 与原始 updates 不一致');
    }
    this.albumBatches.set(String(record.batchId), retained);
    for (const update of updates) {
      const id = Number(update.update_id);
      this.albumBatchByUpdate.set(id, String(record.batchId));
      if (!this.journal.hasOriginal(id)) this.journal.indexOriginal(id, update);
    }
  }

  markFollowUpBatch(updates) {
    const sorted = [...updates].sort((left, right) => Number(left.update_id) - Number(right.update_id));
    const message = sorted[0]?.message;
    const updateIds = sorted.map((update) => Number(update.update_id));
    const batchId = `${message?.chat?.id}:followups:${updateIds.join(',')}`;
    const existing = this.albumBatches.get(batchId);
    if (existing) return existing;
    const record = { state: 'followup-batch', batchId, chatId: String(message?.chat?.id), primaryUpdateId: updateIds[0],
      causalIds: [updateIds[0]], updateIds, updates: JSON.parse(JSON.stringify(sorted)) };
    this.indexFollowUpBatch({ ...record });
    this.albumBatches.delete(batchId);
    for (const id of updateIds) this.albumBatchByUpdate.delete(id);
    return this.journal.append(record);
  }

  markFollowUpDone(record) {
    const frozen = this.albumBatches.get(String(record?.batchId));
    if (!frozen || frozen.state !== 'followup-batch') throw new Error('followup-done 缺 frozen membership');
    for (const id of frozen.updateIds.map(Number)) if (!this.journal.isDone(id)) this.journal.markDone(id);
  }

  // 人类改了合并那一轮里的某一条：找到它属于哪一批（编辑重答要按整批的原话换掉这一句）。
  latestFollowUpEdits(batchId) {
    let latest = null;
    for (const state of this.journal.headers()) {
      if (state.state === 'done' && state.update?.batchEdit?.batchId === batchId &&
          (!latest || state.updateId > latest.updateId)) latest = state;
    }
    return latest ? this.journal.getState(Number(latest.updateId)).update.batchEdit.edits || {} : {};
  }

  followUpBatchForMessage(chatId, messageId) {
    for (const record of this.albumBatches.values()) {
      if (record.state !== 'followup-batch' || String(record.chatId) !== String(chatId)) continue;
      if (record.updates.some((update) => Number(update.message?.message_id) === Number(messageId))) return record;
    }
    return null;
  }

  mediaAlbumForMessage(chatId, messageId) {
    for (const record of this.albumBatches.values()) {
      if (record.state === 'album-batch' && String(record.chatId) === String(chatId)
          && record.updates.some(u => u.message?.message_id === messageId)) return record;
    }
    return null;
  }

  albumBatchForUpdate(updateId) {
    const batchId = this.albumBatchByUpdate.get(Number(updateId));
    return batchId ? this.albumBatches.get(batchId) || null : null;
  }

  hasLegacyCompletedAlbumSibling(update) {
    const message = update?.message;
    if (!message?.media_group_id) return false;
    return [...this.journal.headers()].some((entry) => {
      const sibling = (entry.update || this.journal.getOriginalHeader(Number(entry.updateId)))?.message;
      return entry.state === 'done' && Number(entry.updateId) !== Number(update.update_id)
        && !this.albumBatchByUpdate.has(Number(entry.updateId))
        && String(sibling?.chat?.id) === String(message.chat?.id)
        && String(sibling?.message_thread_id ?? '') === String(message.message_thread_id ?? '')
        && String(sibling?.media_group_id) === String(message.media_group_id);
    });
  }

  markAlbumDone(record) {
    const frozen = this.albumBatches.get(String(record?.batchId));
    if (!frozen) throw new Error('album-done 缺 frozen membership');
    // One append/fsync is the whole-album commit, never a loop of partial done writes.
    const engineAcks = Object.fromEntries(frozen.updateIds.map(id => [id, engineAckRecords(this.journal.getHeader(Number(id)), true)]));
    return this.journal.append({ state: 'album-done', batchId: frozen.batchId, updateIds: frozen.updateIds, engineAcks });
  }
}

module.exports = { InboxBatches };

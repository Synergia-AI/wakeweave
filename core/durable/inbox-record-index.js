// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const { hash } = require('node:crypto');
const { isGroupOrderBlocked } = require('./inbox-queries');

let scratch;

// 位置只在当前索引代内使用。公开查询返回解码后的普通对象，旧结果可跨压缩保留。
class InboxRecordLocation {
  constructor(file, offset, raw) {
    this.file = file;
    this.offset = offset;
    this.length = raw.length;
    this.digest = hash('sha256', raw, 'base64');
  }
  read() {
    const fd = fs.openSync(this.file, 'r');
    try {
      scratch ??= Buffer.allocUnsafe(64 * 1024);
      const bytes = this.length <= scratch.length ? scratch.subarray(0, this.length) : Buffer.allocUnsafe(this.length);
      let pos = 0;
      while (pos < bytes.length) {
        const read = fs.readSync(fd, bytes, pos, bytes.length - pos, this.offset + pos);
        if (!read) throw Error('durable_inbox_record_changed');
        pos += read;
      }
      if (hash('sha256', bytes, 'base64') !== this.digest) throw Error('durable_inbox_record_changed');
      return JSON.parse(bytes.toString('utf8'));
    } finally { fs.closeSync(fd); }
  }
}

// 维持 Map 的键、遍历顺序和原有的热写接口。两个索引可以共用同一个磁盘位置。
class InboxRecordIndex extends Map {
  #unfinished;
  #byUpdateId;
  #byJournalOrder;
  #nextOrder = 0;

  constructor(originals = false) {
    super();
    this.originals = originals;
    if (!originals) this.#unfinished = new Set();
  }
  #setRecord(key, slot) {
    if (this.#unfinished) {
      slot.order = super.get(key)?.order ?? this.#nextOrder++;
      const header = slot.location ? slot.header : slot.value;
      const terminal = ['done', 'dead-letter', 'operator-paused'].includes(header?.state);
      if (terminal && this.#unfinished.delete(key)) this.#invalidateUnfinishedOrder();
      if (!terminal && !this.#unfinished.has(key)) {
        this.#unfinished.add(key);
        this.#invalidateUnfinishedOrder();
      }
    }
    super.set(key, slot);
  }
  #invalidateUnfinishedOrder() {
    this.#byUpdateId = undefined;
    this.#byJournalOrder = undefined;
  }
  locate(key, location, header) { this.#setRecord(key, { location, header }); }
  set(key, value) { this.#setRecord(key, { value }); return this; }
  delete(key) {
    if (this.#unfinished?.delete(key)) this.#invalidateUnfinishedOrder();
    return super.delete(key);
  }
  clear() {
    this.#unfinished?.clear();
    this.#invalidateUnfinishedOrder();
    this.#nextOrder = 0;
    super.clear();
  }
  get(key) {
    const slot = super.get(key);
    if (!slot?.location) return slot?.value;
    const row = slot.location.read();
    return this.originals ? row.update : row;
  }
  header(key) {
    const slot = super.get(key);
    return slot?.location ? slot.header : slot?.value;
  }
  *headers(excluded) {
    for (const slot of super.values()) {
      const header = slot.location ? slot.header : slot.value;
      if (!excluded?.includes(header.state)) yield header;
    }
  }
  *unfinishedHeaders({ journalOrder = false } = {}) {
    if (!this.#unfinished?.size) return;
    // 只在成员变化时重新排未终结编号。首次入账次序供已有查询和回调沿用。
    const keys = journalOrder
      ? this.#byJournalOrder ??= [...this.#unfinished].sort((a, b) => super.get(a).order - super.get(b).order)
      : this.#byUpdateId ??= [...this.#unfinished].sort((a, b) => a - b);
    for (const key of keys) yield this.header(key);
  }
  *values(excluded) {
    for (const [key, slot] of super.entries()) {
      if (excluded?.includes((slot.header ?? slot.value)?.state)) continue;
      yield this.get(key);
    }
  }
  *entries() { for (const key of this.keys()) yield [key, this.get(key)]; }
  [Symbol.iterator]() { return this.entries(); }
  forEach(fn, receiver) { for (const [key, value] of this) fn.call(receiver, value, key, this); }
}

function stateHeader(entry) {
  const { updateId, state, engineRecovery, engineAcks } = entry;
  const update = entry.update;
  const message = update?.message;
  // 组批查询只看修改归属和旧相册成员；不把整段文字、附件或实体数组挂在头上。
  const meta = update && {
    update_id: update.update_id,
    ...(update.batchEdit ? { batchEdit: { batchId: update.batchEdit.batchId } } : {}),
    ...(update.edited_message ? { edited_message: { chat: { id: update.edited_message.chat?.id } } } : {}),
    ...(message ? { message: { message_id: message.message_id,
      ...(String(message.text || message.caption || '').trimStart().startsWith('/') ? { text: '/' } : {}),
      media_group_id: message.media_group_id,
      message_thread_id: message.message_thread_id, chat: { id: message.chat?.id } } } : {}),
  };
  return { updateId, state, engineRecovery, engineAcks, update: meta, nextRetryAt: entry.nextRetryAt,
    attempts: entry.attempts, disposition: entry.disposition,
    ...(isGroupOrderBlocked(entry) ? { pauseCode: 'GROUP_ORDER_BLOCKED' } : {}) };
}

// 桥恢复和只读计数按相同优先级分派。专用记录可以同时带 updateId。
function inboxRecordKind(entry) {
  switch (entry.state) {
    case 'outbound-ack':
    case 'outbound-attempt':
      if (entry.deliveryKey) return entry.state;
      break;
    case 'group-batch':
      if (entry.batchId && Array.isArray(entry.updateIds)) return entry.state;
      break;
    case 'followup-batch':
    case 'album-batch':
    case 'album-done':
      return entry.state;
    case 'operation-result':
      if (entry.operationKey) return entry.state;
      break;
  }
  return Number.isFinite(Number(entry.updateId)) ? 'update' : 'metadata';
}

module.exports = { inboxRecordKind, InboxRecordIndex, InboxRecordLocation, stateHeader };

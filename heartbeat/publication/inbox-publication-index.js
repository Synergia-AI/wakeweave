// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const { hash } = require('node:crypto');
const { readRange } = require('../../core/durable/file-range');
const { InboxReceiptRecovery } = require('./inbox-receipt-recovery');
const pageSize = 1024;

// 同一代的位置只指向一个文件。页内序号由已校验连续的 seq 给出，偏移支持超过 4 GiB 的账。
class PublicationPositions {
  constructor() {
    this.pages = [];
    this.hot = new Map();
  }
  locate(slot, file, offset, bytes) {
    this.file = file;
    const page = this.pages[Math.floor(slot / pageSize)] ??= {
      offsets: new Float64Array(pageSize), lengths: new Uint32Array(pageSize), digests: Buffer.alloc(pageSize * 32),
    };
    const i = slot % pageSize;
    page.offsets[i] = offset;
    page.lengths[i] = bytes.length;
    hash('sha256', bytes, 'buffer').copy(page.digests, i * 32);
  }
  read(slot) {
    if (this.hot.has(slot)) return this.hot.get(slot);
    return this.readCold(slot);
  }
  readCold(slot) {
    const page = this.pages[Math.floor(slot / pageSize)], i = slot % pageSize;
    const length = page.lengths[i], bytes = Buffer.allocUnsafe(length);
    const fd = fs.openSync(this.file, 'r');
    try {
      readRange(fd, page.offsets[i], bytes);
    } finally { fs.closeSync(fd); }
    if (!hash('sha256', bytes, 'buffer').equals(page.digests.subarray(i * 32, (i + 1) * 32))) {
      throw Error('durable_inbox_record_changed');
    }
    return JSON.parse(bytes.toString('utf8'));
  }
}

// 旧调用方可持有数组、按下标访问或 structuredClone。仅在取这种数组时建立访问器。
class PublicationList {
  constructor(index, slots) {
    this.index = index;
    this.slots = slots;
    this.view = null;
  }
  append(slot) {
    this.slots?.push(slot);
    const array = this.view?.deref();
    if (array) this.define(array, slot);
  }
  define(array, slot) {
    Object.defineProperty(array, array.length, { enumerable: true, configurable: true,
      get: this.index.get.bind(this.index, slot) });
  }
  array() {
    const existing = this.view?.deref();
    if (existing) return existing;
    const array = [];
    for (let i = 0; i < (this.slots?.length ?? this.index.length); i++) this.define(array, this.slots?.[i] ?? i);
    this.view = new WeakRef(array);
    return array;
  }
}

// 去重表只存序号，类型表只存该类型的有序序号。普通 Map 的所有遍历入口都返回记录。
class PublicationMap extends Map {
  constructor(resolve) { super(); this.resolve = resolve; }
  stored(key) { return super.get(key); }
  get(key) {
    const value = this.stored(key);
    return value === undefined ? undefined : this.resolve(value);
  }
  *entries() { for (const key of this.keys()) yield [key, this.get(key)]; }
  *values() { for (const key of this.keys()) yield this.get(key); }
  [Symbol.iterator]() { return this.entries(); }
  forEach(fn, receiver) { for (const [key, value] of this) fn.call(receiver, value, key, this); }
}

class PublicationIndex {
  constructor() {
    this.length = 0;
    this.ordered = new PublicationList(this);
    this.ids = new PublicationMap(slot => this.get(slot));
    this.types = new PublicationMap(list => list.array());
    this.positions = new PublicationPositions();
    this.recovery = new InboxReceiptRecovery(seq => this.copy(seq - 1));
    this.lastHash = null;
    // 仅向调用方交出过的信封才需要维持对象身份；弱引用不把正文钉在索引上。
    this.exposed = new Map();
    this.collected = new FinalizationRegistry(({ slot, ref }) => {
      if (this.exposed.get(slot) === ref) this.exposed.delete(slot);
    });
  }
  get records() { return this.ordered.array(); }
  *[Symbol.iterator]() { for (let i = 0; i < this.length; i++) yield this.positions.read(i); }
  copy(slot) {
    return this.positions.hot.has(slot) ? structuredClone(this.positions.hot.get(slot)) : this.positions.read(slot);
  }
  copyById(id) {
    const slot = this.ids.stored(id);
    return slot === undefined ? null : this.copy(slot);
  }
  get(slot) {
    if (this.positions.hot.has(slot)) return this.positions.hot.get(slot);
    const prior = this.exposed.get(slot)?.deref();
    if (prior) return prior;
    const record = this.positions.read(slot);
    Object.defineProperty(record, 'payload', { configurable: true, enumerable: true,
      get: () => this.positions.read(slot).payload });
    const ref = new WeakRef(record);
    this.exposed.set(slot, ref);
    this.collected.register(record, { slot, ref });
    return record;
  }
  publishPositions(next) {
    for (const [slot, record] of this.positions.hot) {
      Object.defineProperty(record, 'payload', { enumerable: true, configurable: true,
        get: () => this.positions.readCold(slot).payload });
      next.hot.set(slot, record);
    }
    this.positions = next;
  }
  add(record, location) {
    const slot = this.length++;
    this.ordered.append(slot);
    this.ids.set(record.id, slot);
    let group = this.types.stored(record.type);
    if (!group) this.types.set(record.type, group = new PublicationList(this, []));
    group.append(slot);
    this.lastHash = record.hash;
    if (location) this.positions.locate(slot, location.file, location.offset, location.bytes);
    else this.positions.hot.set(slot, structuredClone(record));
    this.recovery.add(location ? record : this.positions.hot.get(slot));
  }
}
module.exports = { PublicationIndex, PublicationPositions };

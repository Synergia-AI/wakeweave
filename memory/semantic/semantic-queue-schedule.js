// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { unique } = require('./semantic-projection-readout.js');
const { ACTIONABLE_QUEUE_STATUSES } = require('./semantic-queue-index.js');
const { operationalDayKey, weekKeyForDay } = require('../../core/history/memory-time.js');

class SemanticQueueSchedule {
  constructor({ readIndex, readRecord, timePolicy, verifyPolicy }) {
    this.readIndex = readIndex;
    this.readRecord = readRecord;
    this.timePolicy = timePolicy;
    this.verifyPolicy = verifyPolicy;
    this.requested = new Set();
  }

  requestedPeriods() { return [...this.requested]; }

  hasRequests() { return this.requested.size > 0; }

  periodsFor(record) {
    const at = record?.packet?.occurredTo || record?.packet?.occurredFrom;
    if (!at) return [];
    const day = operationalDayKey(at, this.timePolicy());
    if (!day) return [];
    return [day, weekKeyForDay(day)];
  }

  requestPeriod(period) {
    const key = String(period || '').trim();
    if (key !== 'all' && !/^\d{4}-\d{2}-\d{2}$/.test(key)) {
      throw new Error('requestPeriod 需要形如 2026-08-24 的日期，或 all');
    }
    this.requested.add(key);
    return this.pendingCountForPeriod(key);
  }

  pendingCountForPeriod(period) {
    const key = String(period || '').trim();
    const index = this.readIndex();
    let count = 0;
    for (const packetId of index.actionablePacketIds) {
      const record = index.latest.get(String(packetId));
      if (!record) continue;
      if (key === 'all' || this.periodsFor(record).includes(key)) count += 1;
    }
    return count;
  }

  nextPending({ packetIds = null } = {}) {
    const index = this.readIndex();
    let candidateIds = packetIds
      ? unique(packetIds)
      : [...index.actionablePacketIds];
    // 按需闸门：只在「没有点名具体 packet」时生效——ensurePackets / partial review
    // 这类显式指名的调用照旧直通，不受影响。
    if (!packetIds && this.verifyPolicy() === 'on-demand' && !this.requested.has('all')) {
      if (!this.requested.size) return null;
      candidateIds = candidateIds.filter((packetId) => {
        const record = index.latest.get(String(packetId));
        return record && this.periodsFor(record)
          .some((period) => this.requested.has(period));
      });
      // 点名的时段都消化干净了，撤掉点名，回到「平时一个包都不动」。
      if (!candidateIds.length) { this.requested.clear(); return null; }
    }
    const now = Date.now();
    let best = null;
    const compare = (left, right) => (
      (
        (right.status === 'partial_review_pending' ? 1 : 0)
        - (left.status === 'partial_review_pending' ? 1 : 0)
      )
      ||
      (
        { live: 0, 'rebuild-priority': 1, historical: 2 }[left.queueClass || 'live']
        - { live: 0, 'rebuild-priority': 1, historical: 2 }[right.queueClass || 'live']
      )
      || (
        Date.parse(left.updatedAt || left.packet?.occurredFrom || '')
        - Date.parse(right.updatedAt || right.packet?.occurredFrom || '')
      )
    );
    for (const packetId of candidateIds) {
      const record = index.latest.get(String(packetId));
      const retryDue = !record?.nextRetryAt
        || Date.parse(record.nextRetryAt) <= now;
      if (
        !record
        || !ACTIONABLE_QUEUE_STATUSES.has(String(record.status || ''))
        || !retryDue
      ) continue;
      if (!best || compare(record, best) < 0) best = record;
    }
    return best && this.readRecord(best.packetId);
  }

  earliestPendingRetryAt() {
    const index = this.readIndex();
    let earliest = Infinity;
    for (const packetId of index.actionablePacketIds) {
      const value = Date.parse(index.latest.get(packetId)?.nextRetryAt || '');
      if (Number.isFinite(value) && value < earliest) earliest = value;
    }
    return Number.isFinite(earliest) ? new Date(earliest).toISOString() : null;
  }
}

module.exports = { SemanticQueueSchedule };

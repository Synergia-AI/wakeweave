// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { fileStatSignature, sameFileStat } = require('./semantic-journal-io.js');
const { storedSourceKeys } = require('./semantic-source-identity.js');

const ACTIONABLE_QUEUE_STATUSES = new Set(['pending', 'retry', 'partial_review_pending']);

// 常驻内存只留排队要看的几个字段、来源键和原文在账里的位置。整包原文用到时再按位置读。
function queueHeader(record, offset, length) {
  return {
    packetId: String(record.packetId), status: record.status, queueClass: record.queueClass,
    updatedAt: record.updatedAt, nextRetryAt: record.nextRetryAt,
    packet: { occurredFrom: record.packet?.occurredFrom, occurredTo: record.packet?.occurredTo },
    sources: storedSourceKeys(record.packet?.rawMessages), offset, length,
  };
}

const packHeader = row => [row.packetId, row.status, row.queueClass, row.updatedAt, row.nextRetryAt,
  row.packet.occurredFrom, row.packet.occurredTo, row.sources, row.offset, row.length];

function unpackHeader([packetId, status, queueClass, updatedAt, nextRetryAt, occurredFrom, occurredTo, sources, offset, length]) {
  return { packetId, status, queueClass, updatedAt, nextRetryAt, packet: { occurredFrom, occurredTo }, sources, offset, length };
}

function incrementQueueStatus(counts, status, amount) {
  const key = String(status || 'unknown');
  const next = Number(counts.get(key) || 0) + amount;
  if (next > 0) counts.set(key, next);
  else counts.delete(key);
}

function buildQueueIndex(latest, signature) {
  const counts = new Map();
  const actionablePacketIds = new Set();
  for (const header of latest.values()) {
    incrementQueueStatus(counts, header.status, 1);
    if (ACTIONABLE_QUEUE_STATUSES.has(String(header.status || ''))) actionablePacketIds.add(header.packetId);
  }
  return { latest, counts, actionablePacketIds, signature };
}

function updateQueueIndex(index, header) {
  const { packetId } = header;
  const prior = index.latest.get(packetId);
  if (prior) {
    incrementQueueStatus(index.counts, prior.status, -1);
    index.actionablePacketIds.delete(packetId);
  }
  index.latest.set(packetId, header);
  incrementQueueStatus(index.counts, header.status, 1);
  if (ACTIONABLE_QUEUE_STATUSES.has(String(header.status || ''))) index.actionablePacketIds.add(packetId);
}

module.exports = { ACTIONABLE_QUEUE_STATUSES, queueFileStatSignature: fileStatSignature, sameQueueFileStat: sameFileStat,
  queueHeader, packHeader, unpackHeader, buildQueueIndex, updateQueueIndex };

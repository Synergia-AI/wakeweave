// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { createSemanticPacket } = require('./semantic-memory-pipeline.js');
const { rawMessageSourceEquivalent, rawMessageIdConflict, scopedSourceId, scopedAssistantAlias, sourceCoverageForQueue } = require('./semantic-source-identity.js');

function enqueuePacket(packetInput, { enabled, ensureEntities, findRecord, appendRecord }) {
  if (!enabled()) return { status: 'disabled', packetId: null };
  const rawMessages = (packetInput.rawMessages || []).map((message) => ({ ...message }));
  ensureEntities(rawMessages);
  const packet = createSemanticPacket({ ...packetInput, rawMessages });
  const existing = findRecord(packet.packetId);
  if (['completed', 'needs_human_review'].includes(existing?.status)) {
    return { status: 'completed', packetId: packet.packetId, duplicate: true };
  }
  if (['pending', 'retry', 'partial_review_pending'].includes(existing?.status)) {
    return { status: existing.status, packetId: packet.packetId, duplicate: true };
  }
  appendRecord({
    packetId: packet.packetId,
    status: 'pending',
    attempts: 0,
    nextRetryAt: null,
    packet,
    queueClass: 'live',
  });
  return { status: 'pending', packetId: packet.packetId, duplicate: false };
}

function enqueuePacketBatch(packetInputs, { queueClass = 'historical' }, { enabled, findRecord, sourceRecords, ensureEntities, now, commitRecords }) {
  if (!enabled()) return { status: 'disabled', queued: 0, duplicates: 0 };
  if (!['live', 'rebuild-priority', 'historical'].includes(queueClass)) {
    throw new Error(`未知 semantic queueClass：${queueClass}`);
  }
  const prepared = (packetInputs || []).map((packetInput) => ({
    ...packetInput,
    rawMessages: (packetInput.rawMessages || []).map((message) => ({ ...message })),
  }));
  const originals = prepared.map((packetInput) => createSemanticPacket(packetInput));
  // 只取可能和本批同源的在册记录，其余的不影响去重、冲突和覆盖判断。
  const queueRecords = sourceRecords(originals.flatMap((packet) => packet.rawMessages));
  const activeMessages = queueClass === 'live'
    ? queueRecords.flatMap((record) => record.packet?.rawMessages || [])
    : [];
  const activeById = new Map();
  const activeByAlias = new Map();
  const addActive = (message) => {
    const id = scopedSourceId(message);
    if (!activeById.has(id)) activeById.set(id, []);
    activeById.get(id).push(message);
    const alias = scopedAssistantAlias(message);
    if (alias) {
      if (!activeByAlias.has(alias)) activeByAlias.set(alias, []);
      activeByAlias.get(alias).push(message);
    }
  };
  if (queueClass === 'live') activeMessages.forEach(addActive);
  let liveSourceDuplicates = 0;
  const packets = [];
  for (const [index, packetInput] of prepared.entries()) {
    const original = originals[index];
    if (queueClass !== 'live') {
      packets.push(original);
      continue;
    }
    const fresh = [];
    for (const message of original.rawMessages) {
      const sameId = activeById.get(scopedSourceId(message)) || [];
      const alias = scopedAssistantAlias(message);
      const possibleAliases = alias ? activeByAlias.get(alias) || [] : [];
      const conflict = sameId.find((prior) => rawMessageIdConflict(message, prior));
      if (conflict) {
        const error = new Error(`semantic source messageId 相同但正文哈希不同：${message.messageId}`);
        error.code = 'SEMANTIC_SOURCE_ID_CONFLICT';
        throw error;
      }
      if ([...sameId, ...possibleAliases].some((prior) => rawMessageSourceEquivalent(message, prior))) {
        liveSourceDuplicates += 1;
        continue;
      }
      fresh.push(message);
      addActive(message);
    }
    if (!fresh.length) continue;
    // 去重可能移走本包内被回复的旧消息。此时 reply target 仍在 durable
    // inbox，却不在这一个新 packet 的证据集合中；不能继续宣称它可在本包取证。
    const freshIds = new Set(fresh.map((message) => String(message.messageId)));
    const packetMessages = fresh.map((message) => (
      message.replyToMessageId
        && !freshIds.has(String(message.replyToMessageId))
        ? { ...message, replyTargetAvailable: false }
        : message
    ));
    packets.push(fresh.length === original.rawMessages.length
      ? original
      : createSemanticPacket({
        ...packetInput,
        packetId: null,
        cursorStart: null,
        cursorEnd: null,
        rawMessages: packetMessages,
      }));
  }
  const existing = new Map(packets.map((packet) => [packet.packetId, findRecord(packet.packetId)]));
  const inspectCoverage = sourceCoverageForQueue(queueRecords);
  const coverageByPacketId = new Map();
  const overlapConflicts = [];
  for (const packet of packets) {
    const current = existing.get(packet.packetId);
    if (current && [
      'pending',
      'retry',
      'partial_review_pending',
      'needs_human_review',
      'completed',
    ].includes(current.status)) continue;
    const coverage = queueClass === 'live'
      ? { status: 'none', totalMessages: packet.rawMessages.length, coveredMessages: 0,
        coveringPacketIds: [] }
      : inspectCoverage(packet);
    coverageByPacketId.set(packet.packetId, coverage);
    if (coverage.status === 'partial') {
      overlapConflicts.push({
        packetId: packet.packetId,
        totalMessages: coverage.totalMessages,
        coveredMessages: coverage.coveredMessages,
        coveringPacketIds: coverage.coveringPacketIds,
      });
    }
  }
  if (overlapConflicts.length) {
    const error = new Error(
      'semantic 历史导入与现有 durable source 部分重叠；已在写入前拒绝',
    );
    error.code = 'SEMANTIC_SOURCE_OVERLAP_CONFLICT';
    error.details = overlapConflicts;
    throw error;
  }
  ensureEntities(
    packets
      .filter((packet) => coverageByPacketId.get(packet.packetId)?.status !== 'full')
      .flatMap((packet) => packet.rawMessages),
  );
  let queued = 0;
  let duplicates = 0;
  let sourceDuplicates = liveSourceDuplicates;
  let promoted = 0;
  const appendRecords = [];
  const queueRank = { live: 0, 'rebuild-priority': 1, historical: 2 };
  for (const packet of packets) {
    const current = existing.get(packet.packetId);
    if (current && [
      'pending',
      'retry',
      'partial_review_pending',
      'needs_human_review',
      'completed',
    ].includes(current.status)) {
      if (
        current.status !== 'completed'
        && queueRank[queueClass] < queueRank[current.queueClass || 'live']
      ) {
        const upgraded = {
          ...current,
          queueClass,
          updatedAt: now(),
        };
        appendRecords.push(upgraded);
        existing.set(packet.packetId, upgraded);
        promoted += 1;
        continue;
      }
      duplicates += 1;
      continue;
    }
    if (coverageByPacketId.get(packet.packetId)?.status === 'full') {
      sourceDuplicates += 1;
      continue;
    }
    const record = {
      schemaVersion: 1,
      packetId: packet.packetId,
      status: 'pending',
      attempts: 0,
      nextRetryAt: null,
      packet,
      queueClass,
      updatedAt: now(),
    };
    appendRecords.push(record);
    existing.set(packet.packetId, record);
    queued += 1;
  }
  commitRecords(appendRecords);
  return {
    status: 'pending',
    queued,
    duplicates,
    sourceDuplicates,
    overlapConflicts: 0,
    promoted,
    queueClass,
    packetIds: packets.map((packet) => packet.packetId),
  };
}

module.exports = { enqueuePacket, enqueuePacketBatch };

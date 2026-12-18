// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

function inspectFullReadiness({
  rounds = [],
  packets = [],
  queueRecords = [],
} = {}) {
  const activeRounds = Array.isArray(rounds) ? rounds : [];
  const packetIds = activeRounds.map((round) => String(round?.semanticPacketId || '').trim());
  const unboundRoundIndexes = packetIds
    .map((packetId, index) => (packetId ? null : index))
    .filter((index) => index !== null);
  const packetUseCounts = new Map();
  for (const packetId of packetIds.filter(Boolean)) {
    packetUseCounts.set(packetId, Number(packetUseCounts.get(packetId) || 0) + 1);
  }
  const duplicatePacketIds = [...packetUseCounts]
    .filter(([, count]) => count > 1)
    .map(([packetId]) => packetId)
    .sort();
  const committedPacketIds = new Set(
    (Array.isArray(packets) ? packets : [])
      .filter((packet) => [
        'committed',
        'committed_after_review',
        'human_resolved',
      ].includes(packet?.status))
      .map((packet) => String(packet.packetId || ''))
      .filter(Boolean),
  );
  const queueStatusByPacketId = new Map(
    (Array.isArray(queueRecords) ? queueRecords : [])
      .map((record) => [
        String(record?.packetId || ''),
        String(record?.status || 'unknown'),
      ])
      .filter(([packetId]) => packetId),
  );
  const uniquePacketIds = [...packetUseCounts.keys()].sort();
  const uncommittedPacketIds = uniquePacketIds
    .filter((packetId) => !committedPacketIds.has(packetId));
  const uncommittedQueueStatus = Object.fromEntries(
    uncommittedPacketIds.map((packetId) => [
      packetId,
      queueStatusByPacketId.get(packetId) || 'missing',
    ]),
  );
  return {
    ready: (
      unboundRoundIndexes.length === 0
      && duplicatePacketIds.length === 0
      && uncommittedPacketIds.length === 0
    ),
    activeRoundCount: activeRounds.length,
    boundRoundCount: activeRounds.length - unboundRoundIndexes.length,
    uniquePacketCount: uniquePacketIds.length,
    unboundRoundIndexes,
    duplicatePacketIds,
    uncommittedPacketIds,
    uncommittedQueueStatus,
  };
}

module.exports = { inspectFullReadiness };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { unique, projectionText } = require('./semantic-projection-readout.js');
const { stableHash } = require('./semantic-memory-pipeline.js');

async function foldRounds(rounds, { fullMode, ensurePackets, projections, materialize, store }) {
  if (!fullMode) {
    throw new Error('verified fold 仅在 semanticMemoryMode=full 生效');
  }
  const packetIds = unique((rounds || []).map((round) => round.semanticPacketId));
  if (packetIds.length !== (rounds || []).length) {
    throw new Error('待折叠轮次存在未绑定 semantic packet 的旧轮次');
  }
  await ensurePackets(packetIds);
  const projection = await projections.build({
    kind: 'fold',
    packetIds,
    periodKey: `rounds-${stableHash(packetIds, 20)}`,
  });
  materialize(projection);
  const packets = packetIds.map((packetId) => store.packet(packetId)).filter(Boolean);
  const verifiedNoSignal = projection.status === 'unverified_index'
    && packets.length === packetIds.length
    && packets.every((packet) => (
      ['committed', 'committed_after_review', 'human_resolved'].includes(packet.status)
      && packet.extractorNoSignal === true
      && Number(packet.counts?.candidates || 0) === 0
      && Number(packet.counts?.claims || 0) === 0
      && Number(packet.counts?.events || 0) === 0
      && Number(packet.counts?.failures || 0) === 0
    ));
  if (projection.status !== 'accepted' && !verifiedNoSignal) {
    throw new Error('本批没有可安全折叠的已核验投影，也不是已核验 no-signal');
  }
  return {
    status: verifiedNoSignal ? 'accepted_no_signal' : 'accepted',
    projection,
    text: verifiedNoSignal
      ? '【已核验：本批没有需要进入长期记忆的语义信号；原始对话仍保存在 append-only 档案中。】'
      : projectionText(projection),
  };
}

async function verifiedTextForPackets(packetIds, { enabled, projections }) {
  if (!enabled) return { status: 'disabled', text: '' };
  const ids = unique((packetIds || []).map(String)).filter(Boolean);
  if (!ids.length) return { status: 'no-packets', text: '' };
  const projection = await projections.build({
    kind: 'fold',
    packetIds: ids,
    periodKey: `rounds-${stableHash(ids, 20)}`,
  });
  return { status: projection?.status || 'unknown', text: projectionText(projection) };
}

module.exports = { foldRounds, verifiedTextForPackets };

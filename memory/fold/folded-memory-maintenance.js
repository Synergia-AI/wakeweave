// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

function enqueueFoldedRounds(rounds, semanticMemory, verify) {
  if (!semanticMemory) return { status: 'disabled', queued: 0 };
  if (verify === false) return { status: 'disabled', queued: 0, packetIds: [] };
  const packets = (rounds || [])
    .map(round => Array.isArray(round?.semanticRawMessages) && round.semanticRawMessages.length
      ? { source: round.semanticRawMessages[0]?.channel || 'telegram', rawMessages: round.semanticRawMessages }
      : null)
    .filter(Boolean);
  if (!packets.length) return { status: 'empty', queued: 0, packetIds: [] };
  return semanticMemory.enqueueMany(packets, { queueClass: 'live' });
}

async function finishFoldedMemory(enqueued, { verification, nextCards, writeSnapshot, log }) {
  let semantic = { status: 'disabled' };
  if (verification && enqueued.packetIds?.length) {
    // 核验接收绝对截止时刻，传相对时长无法限时。超时的片段留待核验，卡片和快照照常生成。
    const deadline = Date.now() + verification.budgetMs();
    try {
      await verification.ensure(enqueued.packetIds, { deadline });
      semantic = { status: 'verified', packetIds: enqueued.packetIds };
    } catch (error) {
      if (error?.code !== 'VERIFY_BUDGET_EXCEEDED') throw error;
      log(`[memory] ${diagnosticError(error)}；本批照常出卡、写快照`);
      semantic = {
        status: 'budget-exceeded', verifiedCount: error.verifiedCount, totalCount: error.totalCount,
        packetIds: enqueued.packetIds,
      };
    }
  }
  const cardResults = [];
  const maintainCard = nextCards();
  if (maintainCard) {
    for (let step = 0; step < 16; step += 1) {
      const result = await maintainCard();
      cardResults.push({
        status: String(result?.status || 'unknown'),
        cardType: result?.cardType || result?.card?.cardType || null,
        periodKey: result?.periodKey || result?.card?.period?.key || null,
      });
      if (result?.status !== 'generated') break;
    }
  }
  return { enqueued, semantic, cardResults, snapshot: writeSnapshot() };
}

module.exports = { enqueueFoldedRounds, finishFoldedMemory };

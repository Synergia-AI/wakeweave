// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { unique } = require('./semantic-projection-readout.js');
const { ACTIONABLE_QUEUE_STATUSES } = require('./semantic-queue-index.js');

async function verifyPacketStep(worker, packetIds) {
  if (!worker.enabled()) return { status: 'disabled', pendingCount: 0 };
  const ids = unique(packetIds);
  const record = worker.nextPending({ packetIds: ids });
  if (record) await worker.processRecord(record);
  let verifiedCount = 0;
  const pending = [];
  const unresolved = [];
  for (const id of ids) {
    const queued = worker.queueRecord(id);
    const packet = worker.readPacket(id);
    if (['committed', 'committed_after_review', 'human_resolved'].includes(packet?.status)) {
      verifiedCount += 1;
    } else if (ACTIONABLE_QUEUE_STATUSES.has(queued?.status)) {
      pending.push(queued);
    } else {
      unresolved.push({ packetId: id, status: queued?.status || 'missing-source' });
    }
  }
  const times = pending.map((item) => Date.parse(item.nextRetryAt || '') || 0);
  const nextRetryAt = times.length ? Math.min(...times) : null;
  return { status: pending.length ? 'pending' : unresolved.length ? 'needs-review' : 'verified',
    verifiedCount, totalCount: ids.length, pendingCount: pending.length, unresolved,
    nextRetryAt: nextRetryAt > Date.now() ? nextRetryAt : null };
}

async function ensurePacketBatch(worker, packetIds, { deadline = null } = {}) {
  const wanted = unique(packetIds);
  let done = 0;
  for (const packetId of wanted) {
    while (!['committed', 'committed_after_review', 'human_resolved'].includes(
      worker.readPacket(packetId)?.status,
    )) {
      const record = worker.nextPending({ packetIds: [packetId] });
      if (!record) {
        const queued = worker.queueRecord(packetId);
        if (queued?.status === 'retry' || queued?.lastErrorCode === 'HELPER_QUOTA_WAIT') {
          const error = new Error(`semantic packet ${packetId} 正在退避：${queued.lastError || 'unknown'}`);
          if (queued.lastErrorCode === 'HELPER_QUOTA_WAIT') {
            error.code = queued.lastErrorCode;
            error.retryAt = new Date(queued.nextRetryAt).getTime();
          }
          throw error;
        }
        throw new Error(`semantic packet ${packetId} 未入队或原始来源缺失`);
      }
      if (deadline && Date.now() > deadline) {
        const error = new Error(
          `折叠前核验超出时间预算：已验完 ${done}/${wanted.length} 个片段，剩下的留给冷却后补验`,
        );
        error.code = 'VERIFY_BUDGET_EXCEEDED';
        error.verifiedCount = done;
        error.totalCount = wanted.length;
        throw error;
      }
      await worker.processRecord(record);
    }
    done += 1;
  }
}

module.exports = { verifyPacketStep, ensurePacketBatch };

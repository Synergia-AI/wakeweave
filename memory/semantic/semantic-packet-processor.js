// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { operationalDayKey, weekKeyForDay } = require('../../core/history/memory-time.js');
const QUEUE_RETRY_BASE_MS = 30_000;
const QUEUE_RETRY_MAX_MS = 60 * 60 * 1000;
async function processPacketRecord(record, { store, pipeline, getTimePolicy, projections, materialize, appendRecord, now }) {
  const reviewingPartial = record.status === 'partial_review_pending'
    || record.reviewPhase === true;
  try {
    const priorPacket = reviewingPartial
      ? store.packet(record.packetId, { applyReviews: false })
      : null;
    const priorFailures = reviewingPartial
      ? store.failures().filter((failure) => (
          String(failure.packetId) === String(record.packetId)
          && Number(failure.reviewAttempt || 0) === 0
        ))
      : [];
    const result = await pipeline.processPacket(
      record.packet,
      reviewingPartial
        ? {
            reviewAttempt: 1,
            priorFailures,
            supersedesTransactionId: priorPacket?.transactionId || null,
          }
        : {},
    );
    const packetId = record.packetId;
    const dayKey = operationalDayKey(record.packet.occurredTo, getTimePolicy());
    const weekKey = weekKeyForDay(dayKey);
    const [fold, day, week] = await projections.buildMany([
      { kind: 'fold', packetId },
      { kind: 'day', periodKey: dayKey },
      { kind: 'week', periodKey: weekKey },
    ]);
    for (const projection of [fold, day, week]) materialize(projection);
    if (!reviewingPartial && result.status === 'partial') {
      appendRecord({
        ...record,
        status: 'partial_review_pending',
        attempts: Number(record.attempts || 0) + 1,
        reviewAttempts: 0,
        nextRetryAt: null,
        partialDetectedAt: now(),
        result: {
          status: result.status,
          transactionId: result.transactionId,
          projectionIds: [fold.projectionId, day.projectionId, week.projectionId],
        },
      });
      return {
        status: 'partial-review-queued',
        packetId,
        pipelineStatus: result.status,
        projections: [fold, day, week],
      };
    }
    const reviewNoSignalConflict = reviewingPartial
      && result.packetManifest?.extractorNoSignal === true;
    if (reviewingPartial && (result.status !== 'committed' || reviewNoSignalConflict)) {
      appendRecord({
        ...record,
        status: 'needs_human_review',
        attempts: Number(record.attempts || 0) + 1,
        reviewAttempts: 1,
        nextRetryAt: null,
        reviewCompletedAt: now(),
        result: {
          status: result.status,
          reviewId: result.review?.reviewId || null,
          reviewNoSignalConflict,
          projectionIds: [fold.projectionId, day.projectionId, week.projectionId],
        },
      });
      return {
        status: 'needs-human-review',
        packetId,
        pipelineStatus: result.status,
        reviewNoSignalConflict,
        projections: [fold, day, week],
      };
    }
    appendRecord({
      ...record,
      status: 'completed',
      attempts: Number(record.attempts || 0) + 1,
      nextRetryAt: null,
      completedAt: now(),
      result: {
        status: reviewingPartial ? 'committed_after_review' : result.status,
        reviewId: result.review?.reviewId || null,
        projectionIds: [fold.projectionId, day.projectionId, week.projectionId],
      },
    });
    return {
      status: 'generated',
      packetId,
      pipelineStatus: reviewingPartial ? 'committed_after_review' : result.status,
      projections: [fold, day, week],
    };
  } catch (error) {
    const quotaWait = error?.code === 'HELPER_QUOTA_WAIT';
    const attempts = Number(record.attempts || 0) + (quotaWait ? 0 : 1);
    const retryMs = Math.min(
      QUEUE_RETRY_MAX_MS,
      QUEUE_RETRY_BASE_MS * (2 ** Math.min(attempts - 1, 7)),
    );
    appendRecord({
      ...record,
      status: reviewingPartial ? 'partial_review_pending' : 'retry',
      reviewPhase: reviewingPartial,
      attempts,
      nextRetryAt: new Date(quotaWait ? error.retryAt : Date.now() + retryMs).toISOString(),
      lastErrorCode: error?.code || null,
      lastError: String(error.message || error),
    });
    error.semanticPacketId = record.packetId;
    throw error;
  }
}

module.exports = { processPacketRecord };

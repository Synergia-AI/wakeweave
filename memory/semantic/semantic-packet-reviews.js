// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

function latestPacketReviewsByPacket(reviews = []) {
  const latestReviewByPacket = new Map();
  for (const review of reviews || []) {
    const packetId = String(review?.packetId || '');
    if (!packetId) continue;
    const prior = latestReviewByPacket.get(packetId);
    const priorAttempt = Number(prior?.reviewAttempt || 0);
    const attempt = Number(review?.reviewAttempt || 0);
    const priorAt = Date.parse(prior?.committedAt || prior?.createdAt || '') || 0;
    const at = Date.parse(review?.committedAt || review?.createdAt || '') || 0;
    if (!prior || attempt > priorAttempt || (attempt === priorAttempt && at >= priorAt)) {
      latestReviewByPacket.set(packetId, review);
    }
  }
  return latestReviewByPacket;
}

function applyPacketReview(packet, review, { humanResolutionLabel = 'human_resolution' } = {}) {
  if (!review) return packet;
  const status = review.status === 'committed'
    ? 'committed_after_review'
    : review.status === 'human_resolved'
      ? 'human_resolved'
      : packet.status;
  return {
    ...packet,
    canonicalStatus: packet.status,
    status,
    latestReviewId: review.reviewId,
    latestReviewStatus: review.status,
    reviewAttempt: Number(review.reviewAttempt || 0),
    reviewCounts: review.counts || null,
    resolvedBy: review.status === 'committed'
      ? 'automatic_review'
      : review.status === 'human_resolved'
        ? humanResolutionLabel
        : null,
  };
}

function applyPacketReviews(packets = [], reviews = [], options = {}) {
  const latestReviewByPacket = latestPacketReviewsByPacket(reviews);
  return (packets || []).map((packet) => applyPacketReview(
    packet,
    latestReviewByPacket.get(String(packet?.packetId || '')),
    options,
  ));
}

class SemanticPacketReviews {
  constructor({ paths, journals, humanResolutionLabel, testHooks }) {
    this.paths = paths;
    this.journals = journals;
    this.humanResolutionLabel = humanResolutionLabel;
    this.testHooks = testHooks;
    this._reviewedPacketsCache = null;
    this._packetReviewLookupCache = null;
  }

  packetReviews() {
    return this.journals.latestRecords(this.paths.packetReviews, 'reviewId');
  }

  _latestPacketReviewLookup(
    reviews = this.journals.index(this.paths.packetReviews, 'reviewId'),
  ) {
    if (
      this._packetReviewLookupCache
      && this._packetReviewLookupCache.reviewRevision === reviews.revision
    ) {
      return this._packetReviewLookupCache.byPacketId;
    }
    const byPacketId = latestPacketReviewsByPacket([...reviews.latest.values()]);
    this._packetReviewLookupCache = {
      reviewRevision: reviews.revision,
      byPacketId,
    };
    if (typeof this.testHooks?.onPacketReviewLookupRebuild === 'function') {
      this.testHooks.onPacketReviewLookupRebuild({
        reviews: reviews.latest.size,
        packetsWithReviews: byPacketId.size,
      });
    }
    return byPacketId;
  }

  packets({ applyReviews = true } = {}) {
    const packets = this.journals.index(this.paths.packets, 'packetId');
    if (!applyReviews) return [...packets.latest.values()];
    const reviews = this.journals.index(this.paths.packetReviews, 'reviewId');
    if (
      this._reviewedPacketsCache
      && this._reviewedPacketsCache.packetRevision === packets.revision
      && this._reviewedPacketsCache.reviewRevision === reviews.revision
    ) {
      return this._reviewedPacketsCache.packets;
    }
    const latestReviewByPacket = this._latestPacketReviewLookup(reviews);
    const resolved = [...packets.latest.values()].map((packet) => applyPacketReview(
      packet,
      latestReviewByPacket.get(String(packet?.packetId || '')),
      { humanResolutionLabel: this.humanResolutionLabel },
    ));
    this._reviewedPacketsCache = {
      packetRevision: packets.revision,
      reviewRevision: reviews.revision,
      packets: resolved,
      byId: new Map(resolved.map((packet) => [String(packet.packetId), packet])),
    };
    if (typeof this.testHooks?.onReviewedPacketsRebuild === 'function') {
      this.testHooks.onReviewedPacketsRebuild({
        packets: packets.latest.size,
        reviews: reviews.latest.size,
      });
    }
    return resolved;
  }

  packet(packetId, { applyReviews = true } = {}) {
    const id = String(packetId || '');
    if (!id) return null;
    const packet = this.journals.index(this.paths.packets, 'packetId').latest.get(id) || null;
    if (!packet || !applyReviews) return packet;
    return applyPacketReview(
      packet,
      this._latestPacketReviewLookup().get(id),
      { humanResolutionLabel: this.humanResolutionLabel },
    );
  }
}

module.exports = {
  SemanticPacketReviews,
  applyPacketReviews,
};

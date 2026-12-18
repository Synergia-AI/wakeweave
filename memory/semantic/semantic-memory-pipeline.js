// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const {
  PIPELINE_VERSION,
  stableHash,
  normalizeRawMessage,
  createSemanticPacket,
  semanticPromptPayload,
  canonicalizeRawSenderEntities,
} = require('./semantic-packet.js');
const {
  canonicalizeReadableEntityNames,
  canonicalizeOwnerNarration,
  codePointIndexOf,
  normalizeEvidence,
  candidateReference,
  normalizeClaimCandidate,
} = require('./semantic-claim-normalization.js');
const {
  requiredVerifierFields,
  normalizeVerifierResult,
  validateVerifierEvidence,
  deterministicSourceVerdicts,
  resolveVerificationStatus,
  verifyPacketClaim,
} = require('./semantic-claim-verification.js');
const {
  EVENT_CLAIM_FIELDS,
  IMPORTANCE_DIMENSIONS,
  deterministicImportance,
  normalizeEventCandidate,
} = require('./semantic-event-normalization.js');
const {
  validateClaim,
  validateEvent,
  validateRawMessages,
} = require('./semantic-memory-validators.js');
const {
  normalizeMemoryPolicy,
} = require('../../core/config/memory-policy.js');

function failureRecord({
  packetId,
  stage,
  code,
  message,
  candidateRef = null,
  details = null,
  reviewAttempt = 0,
  now,
}) {
  const body = {
    packetId,
    stage,
    code,
    message: String(message || ''),
    candidateRef,
    details,
    reviewAttempt: Number(reviewAttempt || 0),
  };
  return {
    failureId: `failure:${stableHash(body)}`,
    ...body,
    createdAt: now,
  };
}

class SemanticMemoryPipeline {
  constructor({
    store,
    entities = [],
    sourceEntities = entities,
    extract,
    verify,
    verifyHighRisk = null,
    verifyClaims = null,
    extractorModel = 'unknown',
    extractorPromptVersion = 'semantic-extractor-v1',
    requireSecondaryHighRisk = true,
    memoryPolicy = {},
    clock = () => new Date().toISOString(),
    log = console.log,
  } = {}) {
    if (!store) throw new Error('SemanticMemoryPipeline 缺少 store');
    if (typeof extract !== 'function') throw new Error('SemanticMemoryPipeline 缺少 extract');
    if (typeof verify !== 'function') throw new Error('SemanticMemoryPipeline 缺少 verify');
    this.store = store;
    // `entities` 是只允许 extractor/claims 使用的 canonical registry；历史 raw
    // packet 可能保留 canonicalization 之前的 Telegram alias ID。sourceEntities
    // 保留完整 append-only 来源注册表，只用于验证 raw sender 的确存在以及为模型
    // 映射到 canonical ID，绝不因此允许 claims 写回 alias ID。
    this.useEntityRegistry(sourceEntities, entities);
    this.extract = extract;
    this.verify = verify;
    this.verifyHighRisk = verifyHighRisk;
    this.verifyClaims = typeof verifyClaims === 'function' ? verifyClaims : null;
    this.extractorModel = extractorModel;
    this.extractorPromptVersion = extractorPromptVersion;
    this.requireSecondaryHighRisk = requireSecondaryHighRisk;
    this.memoryPolicy = normalizeMemoryPolicy(memoryPolicy);
    this.clock = clock;
    this.log = log;
    this.store.initialize({ entities: sourceEntities });
  }

  useEntityRegistry(sourceEntities, entities) {
    this.sourceEntities = sourceEntities;
    this.entities = entities;
  }

  async _verifyClaim(claim, packet) {
    return verifyPacketClaim(this, claim, packet);
  }

  async processPacket(packetInput, {
    reviewAttempt = 0,
    priorFailures = [],
    supersedesTransactionId = null,
  } = {}) {
    const packet = packetInput?.rawMessages
      ? createSemanticPacket(packetInput)
      : packetInput;
    if (!packet?.packetId || !Array.isArray(packet.rawMessages)) {
      throw new Error('processPacket 收到无效 packet');
    }
    const rawErrors = validateRawMessages(packet.rawMessages, this.sourceEntities);
    if (rawErrors.length) {
      throw new Error(`raw packet 未通过确定性验证：${rawErrors[0].message}`);
    }
    const modelRawMessages = canonicalizeRawSenderEntities(
      packet.rawMessages,
      this.sourceEntities,
      this.entities,
    );
    // 一切"拿模型输出与来源比对"的判定都必须站在模型看见的那个视图上。模型被
    // 喂的是 canonical sender，如果验证却拿原始 alias 比对，项目 bot 以别名发出
    // 的消息上承载的 claim 会在 P0-ACTOR（speaker 必须等于来源 sender）上必然
    // 被拒——而且模型再也看不到 alias，这个拒绝对它来说完全无法规避。
    // canonicalizeRawSenderEntities 只替换 senderEntityId，text/messageId/
    // textSha256 全部原样，因此 evidence quote 校验不受任何影响。
    const modelPacket = { ...packet, rawMessages: modelRawMessages };
    const transactionId = `transaction:${stableHash({
      pipelineVersion: PIPELINE_VERSION,
      packetId: packet.packetId,
      rawDigest: packet.rawDigest,
      reviewAttempt: Number(reviewAttempt || 0),
    })}`;
    if (this.store.isTransactionCommitted(transactionId)) {
      const review = Number(reviewAttempt || 0) > 0
        ? this.store.packetReviews().find((item) => item.transactionId === transactionId)
        : null;
      const canonicalPacket = review
        ? null
        : this.store.packets({ applyReviews: false })
          .find((item) => item.transactionId === transactionId);
      return {
        status: review?.status || canonicalPacket?.status || 'replayed',
        packetId: packet.packetId,
        transactionId,
        packetManifest: review || canonicalPacket || null,
        claims: [],
        events: [],
        failures: [],
        review,
        replayed: true,
      };
    }
    const now = this.clock();
    let extracted;
    try {
      extracted = await this.extract(semanticPromptPayload(
        modelPacket,
        this.entities,
        Number(reviewAttempt || 0) > 0
          ? {
              attempt: Number(reviewAttempt),
              priorFailures: (priorFailures || []).map((failure) => ({
                stage: String(failure?.stage || 'unknown'),
                code: String(failure?.code || 'unknown'),
                candidateRef: failure?.candidateRef == null
                  ? null
                  : String(failure.candidateRef),
                reason: String(failure?.message || '').slice(0, 500),
              })),
            }
          : null,
      ));
    } catch (error) {
      if (error?.code === 'HELPER_QUOTA_WAIT') throw error;
      const failure = failureRecord({
        packetId: packet.packetId,
        stage: 'extract',
        code: 'EXTRACTOR_UNAVAILABLE',
        message: error.message,
        reviewAttempt,
        now,
      });
      this.store.recordFailure(failure);
      const retryable = new Error(`semantic extractor 失败，cursor 未推进：${diagnosticError(error)}`);
      retryable.cause = error;
      retryable.retryable = true;
      throw retryable;
    }
    if (!extracted || typeof extracted !== 'object') {
      throw new Error('semantic extractor 返回值不是对象');
    }
    const rawById = new Map(
      packet.rawMessages.map((message) => [String(message.messageId), message]),
    );
    const claims = [];
    const failures = [];
    if (Number(reviewAttempt || 0) > 0 && extracted.noSignal === true) {
      failures.push(failureRecord({
        packetId: packet.packetId,
        stage: 'extract',
        code: 'PARTIAL_REVIEW_NO_SIGNAL_CONFLICT',
        message: 'partial packet 重审不能用 noSignal 静默消解既有拒绝证据',
        reviewAttempt,
        now,
      }));
    }
    const refToClaimId = new Map();
    const ambiguousRefs = new Set();
    const bindRef = (ref, claimId) => {
      if (!ref || ambiguousRefs.has(ref)) return;
      const previous = refToClaimId.get(ref);
      if (previous && previous !== claimId) {
        refToClaimId.delete(ref);
        ambiguousRefs.add(ref);
      } else refToClaimId.set(ref, claimId);
    };
    const normalizedGroups = new Map();
    const refOwners = new Map();
    const noteRefOwner = (ref, owner) => {
      if (!ref) return;
      const prior = refOwners.get(ref);
      if (prior && prior !== owner) ambiguousRefs.add(ref);
      else refOwners.set(ref, owner);
    };
    for (const [index, candidate] of (extracted.claims || []).entries()) {
      const ref = candidateReference(candidate, index);
      let referenceOwner = null;
      try {
        const normalized = normalizeClaimCandidate(candidate, {
          packet,
          rawById,
          now,
          extractorModel: this.extractorModel,
          extractorPromptVersion: this.extractorPromptVersion,
          memoryPolicy: this.memoryPolicy,
          entities: this.entities,
          index,
        });
        referenceOwner = normalized.claimId;
        noteRefOwner(ref, referenceOwner);
        if (candidate.claimId) noteRefOwner(String(candidate.claimId), referenceOwner);
        const deterministicErrors = validateClaim(
          normalized,
          modelRawMessages,
          this.entities,
        );
        if (deterministicErrors.length) {
          throw new Error(deterministicErrors.map((error) => error.message).join('; '));
        }
        const group = normalizedGroups.get(normalized.claimId) || {
          normalized,
          candidates: [],
        };
        group.candidates.push({ candidate, ref });
        normalizedGroups.set(normalized.claimId, group);
      } catch (error) {
        if (!referenceOwner) {
          noteRefOwner(ref, `invalid:${index}`);
          if (candidate.claimId) noteRefOwner(String(candidate.claimId), `invalid:${index}`);
        }
        failures.push(failureRecord({
          packetId: packet.packetId,
          stage: 'claim',
          code: 'CLAIM_REJECTED',
          message: error.message,
          candidateRef: ref,
          details: error.details || null,
          reviewAttempt,
          now,
        }));
      }
    }
    const normalizedClaims = [...normalizedGroups.values()].map((group) => group.normalized);
    const verifiedById = new Map();
    let verificationMode = 'serial';
    let verificationMetrics = null;
    if (normalizedClaims.length && this.verifyClaims) {
      try {
        const batchResult = await this.verifyClaims(normalizedClaims, modelPacket);
        for (const verified of batchResult?.claims || []) {
          if (verified?.claimId) verifiedById.set(String(verified.claimId), verified);
        }
        verificationMode = 'microbatch';
        verificationMetrics = batchResult?.metrics || null;
      } catch (error) {
        if (error?.code === 'HELPER_QUOTA_WAIT') throw error;
        // 微批是吞吐优化，不是新的单点故障。契约实现本身若异常，回到原逐条
        // verifier；provider/结构坏结果已经在微批内部按 claim fail-closed。
        verificationMode = 'serial-fallback';
        this.log(`[semantic-memory] microbatch 内部异常，整包回退逐条核验：${diagnosticError(error)}`);
      }
    }
    if (normalizedClaims.length && verifiedById.size === 0 && verificationMode !== 'microbatch') {
      for (const normalized of normalizedClaims) {
        try {
          verifiedById.set(normalized.claimId, await this._verifyClaim(normalized, modelPacket));
        } catch (error) {
          if (error?.code === 'HELPER_QUOTA_WAIT') throw error;
          this.log(`[semantic-memory] serial verifier 异常 ${normalized.claimId}：${diagnosticError(error)}`);
        }
      }
    }
    for (const [claimId, group] of normalizedGroups) {
      const verified = verifiedById.get(claimId);
      try {
        if (!verified) throw new Error(`${verificationMode} verifier 没有返回 claim ${claimId}`);
        const finalErrors = validateClaim(verified, modelRawMessages, this.entities);
        if (finalErrors.length) {
          throw new Error(finalErrors.map((error) => error.message).join('; '));
        }
        claims.push(verified);
        for (const { candidate, ref } of group.candidates) {
          bindRef(ref, verified.claimId);
          // 空串不能当映射 key：event 引用数组若含 ""，missingRefs 检查会被绕过并
          // 解析到最后一个成功 claim，引用被悄悄污染指向无关内容。
          if (candidate.claimId) bindRef(String(candidate.claimId), verified.claimId);
        }
      } catch (error) {
        for (const { ref } of group.candidates) {
          failures.push(failureRecord({
            packetId: packet.packetId,
            stage: 'claim',
            code: 'CLAIM_REJECTED',
            message: error.message,
            candidateRef: ref,
            details: error.details || null,
            reviewAttempt,
            now,
          }));
        }
      }
    }
    const claimsById = new Map(claims.map((claim) => [claim.claimId, claim]));
    const events = [];
    for (const [index, candidate] of (extracted.events || []).entries()) {
      const ref = String(candidate.localId || candidate.eventId || `event-${index}`);
      try {
        const references = [
          ...EVENT_CLAIM_FIELDS.flatMap((field) => candidate[field] || []),
          ...(candidate.relationEdges || []).flatMap((edge) => [
            edge.fromClaimId || edge.fromClaimRef, edge.toClaimId || edge.toClaimRef,
            ...(edge.evidenceClaimIds || edge.evidenceClaimRefs || []),
          ]),
        ].filter(Boolean).map(String);
        const ambiguous = references.filter((ref) => ambiguousRefs.has(ref));
        if (ambiguous.length) throw new Error(`event 引用了歧义 claim：${ambiguous.join(', ')}`);
        const event = normalizeEventCandidate(candidate, {
          packet,
          refToClaimId,
          claimsById,
          memoryPolicy: this.memoryPolicy,
          entities: this.entities,
          index,
        });
        const eventErrors = validateEvent(event, claimsById);
        if (eventErrors.length) {
          throw new Error(eventErrors.map((error) => error.message).join('; '));
        }
        events.push(event);
      } catch (error) {
        failures.push(failureRecord({
          packetId: packet.packetId,
          stage: 'event',
          code: 'EVENT_REJECTED',
          message: error.message,
          candidateRef: ref,
          reviewAttempt,
          now,
        }));
      }
    }
    const acceptedClaims = claims.filter(
      (claim) => claim.verificationStatus === 'supported',
    ).length;
    const acceptedEvents = events.filter((event) => event.status === 'accepted').length;
    const packetManifest = {
      recordType: 'semantic-packet',
      packetId: packet.packetId,
      source: packet.source,
      conversationId: packet.conversationId,
      cursorStart: packet.cursorStart,
      cursorEnd: packet.cursorEnd,
      ingestionCursor: packet.cursorEnd,
      rawMessageCount: packet.rawMessageCount,
      rawMessageIds: packet.rawMessages.map((message) => message.messageId),
      rawDigest: packet.rawDigest,
      occurredFrom: packet.occurredFrom,
      occurredTo: packet.occurredTo,
      extractorNoSignal: extracted.noSignal === true,
      noSignalAudit: extracted.noSignalAudit?.triggered === true
        ? {
            triggered: true,
            hintCount: Number(extracted.noSignalAudit.hintCount) || 0,
            persistedNoSignal: extracted.noSignalAudit.persistedNoSignal === true,
          }
        : null,
      status: failures.length ? 'partial' : 'committed',
      counts: {
        candidates: (extracted.claims || []).length,
        claims: claims.length,
        acceptedClaims,
        events: events.length,
        acceptedEvents,
        failures: failures.length,
      },
      pipelineVersion: PIPELINE_VERSION,
      verification: {
        mode: verificationMode,
        metrics: verificationMetrics,
      },
      reviewAttempt: Number(reviewAttempt || 0),
    };
    const reviewId = Number(reviewAttempt || 0) > 0
      ? `packet-review:${stableHash({
          packetId: packet.packetId,
          rawDigest: packet.rawDigest,
          reviewAttempt: Number(reviewAttempt),
          pipelineVersion: PIPELINE_VERSION,
        })}`
      : null;
    const reviewRecord = reviewId
      ? {
          ...packetManifest,
          recordType: 'semantic-packet-review',
          reviewId,
          reviewAttempt: Number(reviewAttempt),
          supersedesTransactionId: supersedesTransactionId || null,
          priorFailureIds: (priorFailures || [])
            .map((failure) => String(failure?.failureId || ''))
            .filter(Boolean),
          createdAt: now,
        }
      : null;
    const committed = this.store.commitPacket({
      transactionId,
      packetId: packet.packetId,
      source: packet.source,
      ingestionCursor: packet.cursorEnd,
      packetManifest: reviewRecord ? null : packetManifest,
      reviewRecord,
      claims,
      events,
      failures,
    });
    return {
      status: committed.replayed ? 'replayed' : packetManifest.status,
      packetId: packet.packetId,
      transactionId,
      packetManifest,
      claims,
      events,
      failures,
      review: reviewRecord,
      committed,
    };
  }
}

module.exports = {
  EVENT_CLAIM_FIELDS,
  IMPORTANCE_DIMENSIONS,
  PIPELINE_VERSION,
  SemanticMemoryPipeline,
  canonicalizeOwnerNarration,
  canonicalizeRawSenderEntities,
  canonicalizeReadableEntityNames,
  codePointIndexOf,
  createSemanticPacket,
  deterministicImportance,
  normalizeEvidence,
  normalizeRawMessage,
  normalizeVerifierResult,
  deterministicSourceVerdicts,
  requiredVerifierFields,
  resolveVerificationStatus,
  stableHash,
  validateVerifierEvidence,
};

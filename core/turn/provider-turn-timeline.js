// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { toolLoopCausalHash } = require('./tool-loop-evidence.js');

const MAX_PROVIDER_TIMELINE_ATTEMPTS = 128;
// 用户要在前端看每一轮为什么换站：尝试之外再记「决定」——冷却跳过、首选太慢换站、
// 被判成安全模板重抽。afterSequence 是这条决定发生时已经有几次尝试，前端按它插进尝试之间。
const MAX_PROVIDER_TIMELINE_NOTES = 64;

function providerForAttempt({ providers, providerRegistry }, url, model) {
  const knownProviders = [
    ...(Array.isArray(providers) ? providers : []),
    ...(providerRegistry instanceof Map ? providerRegistry.values() : []),
  ];
  const candidates = knownProviders.filter((provider) => String(provider?.url || '') === String(url || ''));
  const exact = candidates.find((provider) => [provider?.model, provider?.foldModel]
    .map(String).includes(String(model || '')));
  const provider = exact || candidates[0] || null;
  return {
    provider: provider?.name || 'unknown',
    station: provider?.stationKey || provider?.name || 'unknown',
    stationLabel: provider?.stationLabel || provider?.stationKey || provider?.name || 'unknown',
  };
}

function createProviderAttemptTimeline(readRoutingState, requestContext = null) {
  const startedAtMs = Date.now();
  const attempts = [];
  const byAttemptId = new Map();
  let nextAttemptId = 1;
  let droppedAttemptCount = 0;
  const notes = [];
  const scope = (context, callKind) => ({
    recordProviderTransport(event = {}) {
      if (event.phase === 'start') {
        const attemptId = `provider-attempt:${nextAttemptId++}`;
        if (attempts.length >= MAX_PROVIDER_TIMELINE_ATTEMPTS) {
          droppedAttemptCount += 1;
          return attemptId;
        }
        const labels = providerForAttempt(readRoutingState(), event.url, event.model);
        const attempt = {
          sequence: attempts.length + 1,
          callKind: String(callKind || 'request'),
          purpose: String(context?.usagePurpose || 'chat'),
          candidatePhase: context?.candidatePhase || null,
          contractRepairAttempt: context?.contractRepairAttempt || null,
          safetyRerollAttempt: context?.safetyRerollAttempt || null,
          continuationAttempt: context?.continuationAttempt || null,
          toolIteration: context?.toolIteration || null,
          ...labels,
          model: event.model || null,
          startedOffsetMs: Math.max(0, Date.now() - startedAtMs),
          elapsedMs: null,
          httpStatus: null,
          outcome: 'started',
          finishReason: null,
          usagePresent: null,
          errorCode: null,
        };
        attempts.push(attempt);
        byAttemptId.set(attemptId, attempt);
        return attemptId;
      }
      const attempt = byAttemptId.get(event.attemptId);
      if (!attempt) return event.attemptId || null;
      if (event.phase === 'end') {
        attempt.elapsedMs = Number.isFinite(Number(event.elapsedMs))
          ? Math.max(0, Math.round(Number(event.elapsedMs)))
          : null;
        attempt.headersElapsedMs = attempt.elapsedMs;
        attempt.httpStatus = Number.isInteger(event.httpStatus) ? event.httpStatus : null;
        attempt.outcome = String(event.outcome || 'unknown');
        attempt.errorCode = event.errorCode == null ? null : String(event.errorCode).slice(0, 80);
      } else if (event.phase === 'result') {
        // elapsedMs 是整次请求（含正文、流式流完）的耗时；只到响应头的那个留在 headersElapsedMs。
        if (Number.isFinite(Number(event.elapsedMs))) attempt.elapsedMs = Math.max(0, Math.round(Number(event.elapsedMs)));
        attempt.outcome = String(event.outcome || attempt.outcome || 'unknown');
        attempt.finishReason = event.finishReason == null ? null : String(event.finishReason);
        attempt.usagePresent = event.usagePresent === true;
        attempt.errorCode = event.errorCode == null ? attempt.errorCode : String(event.errorCode).slice(0, 80);
      }
      return event.attemptId || null;
    },
  });
  return {
    scope,
    note(kind, detail = {}) {
      if (notes.length >= MAX_PROVIDER_TIMELINE_NOTES) return;
      notes.push({ kind: String(kind), offsetMs: Math.max(0, Date.now() - startedAtMs),
        afterSequence: attempts.length, ...detail });
    },
    snapshot() {
      return {
        schemaVersion: 1,
        causalHash: toolLoopCausalHash(requestContext),
        totalElapsedMs: Math.max(0, Date.now() - startedAtMs),
        attemptCount: attempts.length,
        droppedAttemptCount,
        attempts: attempts.map((attempt) => ({ ...attempt })),
        ...(notes.length ? { notes: notes.map((entry) => ({ ...entry })) } : {}),
      };
    },
  };
}

function withoutBlockedText(timeline) {
  if (!Array.isArray(timeline?.notes)) return timeline;
  return { ...timeline, notes: timeline.notes.map(({ text, ...rest }) => rest) };
}

function noteProviderDecision(context, kind, detail) {
  try { context?.providerAttemptTimeline?.note?.(kind, detail); } catch (_) { /* 观察面，不影响主流程 */ }
}

module.exports = { createProviderAttemptTimeline, noteProviderDecision, withoutBlockedText };

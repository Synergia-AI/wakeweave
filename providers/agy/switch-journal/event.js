// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { createHash } = require('node:crypto');

const UNKNOWN = 'unknown';
const KINDS = new Set(['lane_backend', 'account_switch', 'round_fallback']);
const LANES = new Set(['dm', 'heartbeat', 'group']);
const BACKENDS = new Set(['api', 'agy']);
const ACCOUNT_REASONS = new Set(['manual', 'quota', 'auth', 'early', 'model-missing']);
const LANE_REASONS = new Set(['manual-panel', 'manual-command', 'auth', 'consecutive-failures']);
const FALLBACK_REASONS = new Set([
  'auth', 'quota', 'busy', 'timeout', 'unavailable', 'protocol', 'other', 'safety-template', 'rewind-failed',
  'group-lookup-claim', 'group-dispute', 'discarded', 'resume-not-found', 'quota-cooldown', 'agy-busy',
  'model-unavailable', 'model-window-too-small', 'reseed-backoff', 'turn-budget', 'prompt-blocked',
  'stop-reason', 'empty', 'empty-tool-denied', 'dm-heartbeat-json', 'needs-continuation', 'contract-invalid',
  'precheck-unavailable', 'precheck-error', 'needs-model',
]);
const ROUND_OUTCOMES = new Set([
  'agy-error-fallback', 'agy-refused-api', 'agy-discarded-api', 'agy-rejected-api-rewrite', 'agy-tools-api-continue',
]);
// 这些跳过原因明确表示 agy 暂时不能接单。常规分派、首次开窗和让位没有失败证据。
const FAILED_SKIPS = new Set([
  'resume-not-found', 'quota-cooldown', 'agy-busy', 'model-unavailable', 'model-window-too-small', 'reseed-backoff',
]);
const FALLBACK_REASON_PREFIXES = new Set(['auth', 'quota', 'busy', 'timeout', 'unavailable', 'protocol', 'other', 'rewind-failed', 'safety-template', 'stop-reason', 'precheck-error', 'needs-model']);

const known = (set, value) => set.has(value) ? value : UNKNOWN;

function timestamp(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return UNKNOWN;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : UNKNOWN;
}

function accountLabel(value) {
  if (value === '_main' || value === '大号') return '大号';
  // 号池界面使用短号 ID。配置标签、邮箱以及助手的错误详情都不进入账本。
  return typeof value === 'string' && /^[a-z0-9_-]{1,32}$/.test(value) ? value : UNKNOWN;
}

function fallbackReason(value) {
  if (typeof value !== 'string') return UNKNOWN;
  const reason = value.replace(/:window-kept$/, '').replace(/^discarded:(.*):rewound$/, '$1');
  if (FALLBACK_REASONS.has(reason)) return reason;
  const prefix = reason.split(':', 1)[0];
  return known(FALLBACK_REASON_PREFIXES, prefix);
}

function roundIdOf({ turnId, causalKey, at }) {
  if (typeof turnId === 'string' && /^[a-z0-9_-]{1,64}:[0-9]{1,16}$/i.test(turnId)) return turnId;
  if (typeof causalKey !== 'string' || !causalKey || timestamp(at) === UNKNOWN) return undefined;
  return 'causal:' + createHash('sha256').update(JSON.stringify([causalKey, timestamp(at)])).digest('hex').slice(0, 24);
}

function eventFields(raw, source) {
  const { kind } = raw;
  if (!KINDS.has(kind)) return null;
  const account = kind === 'account_switch';
  const fallback = kind === 'round_fallback';
  const label = account ? accountLabel : (value) => known(BACKENDS, value);
  const reason = fallback ? fallbackReason(raw.reason) : known(account ? ACCOUNT_REASONS : LANE_REASONS, raw.reason);
  const roundId = typeof raw.roundId === 'string' && /^causal:[a-f0-9]{24}$/.test(raw.roundId) ? raw.roundId : roundIdOf({ turnId: raw.roundId });
  const outcome = fallback
    ? (raw.outcome === 'routed' ? raw.outcome : UNKNOWN)
    : (raw.outcome === 'ok' || raw.outcome === 'failed' ? raw.outcome : UNKNOWN);
  return {
    at: timestamp(raw.at), kind, lane: known(LANES, raw.lane),
    from: label(raw.from), to: label(raw.to), reason, outcome,
    ...(roundId ? { roundId } : {}),
    source,
  };
}

function roundEvent(record) {
  if (!ROUND_OUTCOMES.has(record.outcome)
      && !(record.outcome === 'api-ineligible' && FAILED_SKIPS.has(record.reason))) return null;
  return {
    at: record.at, kind: 'round_fallback', lane: record.entry === 'terminal' ? 'dm' : record.entry,
    from: 'agy', to: 'api', reason: record.reason, outcome: 'routed', roundId: roundIdOf(record),
  };
}

function recordLaneSwitch(ex, lane, from, to, reason, saved) {
  if (ex.switchJournal && from !== to) {
    ex.switchJournal.record({ at: ex.now(), kind: 'lane_backend', lane, from, to, reason, outcome: saved ? 'ok' : 'failed' });
  }
}

function eventKey(event) {
  if (event.kind === 'round_fallback' && event.roundId) return JSON.stringify([event.kind, event.roundId]);
  const { at, kind, lane, from, to, reason, outcome } = event;
  if (kind === 'account_switch') return JSON.stringify([at, kind, from, to, reason, outcome]);
  return JSON.stringify([at, kind, lane, from, to, reason, outcome]);
}

module.exports = { UNKNOWN, eventFields, roundEvent, roundIdOf, recordLaneSwitch, eventKey };

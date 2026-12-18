// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { createHash } = require('node:crypto');
const C = require('../core/heartbeat-core');
const hash = value => createHash('sha256').update(value).digest('hex');

function createHeartbeatControl({ store, controller, publication, clock = Date.now }) {
  return input => {
    if (store.available === false) throw new Error('heartbeat_journal_requires_reopen');
    const { action, idempotencyKey, expectedRevision } = input;
    const fields = { pause: [], resume: [], 'wake-now': [], 'update-policy': ['intervalMs'], 'set-next': ['nextAt'], 'send-held': ['effectId', 'contentHash'] };
    if (typeof action !== 'string' || !Object.hasOwn(fields, action) || typeof idempotencyKey !== 'string' || !idempotencyKey
        || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error('heartbeat_control_invalid');
    const allowed = ['action', 'idempotencyKey', 'expectedRevision', ...fields[action]];
    if (Object.keys(input).some(key => !allowed.includes(key)) || fields[action].some(key => input[key] === undefined)) {
      throw new Error('heartbeat_control_fields_invalid');
    }
    const request = Object.fromEntries(allowed.map(key => [key, input[key]]));
    const eventId = `heartbeat:control:${hash(idempotencyKey)}`;
    const prior = store.get(eventId);
    if (prior) {
      if (JSON.stringify(prior.payload.request) !== JSON.stringify(request)) throw new Error('heartbeat_control_idempotency_conflict');
      return structuredClone(prior.payload.outcome);
    }
    const state = controller.state(value => ({ schedule: value.schedule }));
    if (expectedRevision !== state.schedule.revision) throw new Error('heartbeat_policy_conflict');
    let schedule = null, releaseEffectId = null;
    let outcome = { action, revision: state.schedule.revision, accepted: true, sent: false };
    if (['pause', 'resume', 'update-policy', 'set-next'].includes(action)) {
      schedule = C.reviseSchedule(state.schedule, { now: clock(), expectedRevision,
        ...(action === 'update-policy' ? { intervalMs: input.intervalMs } : action === 'set-next' ? { nextAt: input.nextAt }
          : { paused: action === 'pause' }) });
      outcome = { ...outcome, revision: schedule.revision, schedule };
    } else if (action === 'send-held') {
      const effect = publication.state(s => s.effects.get(input.effectId)); // 只取相关记录，避免克隆整份发信账的时间和内存开销。
      if (!effect?.status.startsWith('held_') || effect.contentHash !== input.contentHash) throw new Error('heartbeat_held_draft_conflict');
      releaseEffectId = effect.effectId;
      outcome = { ...outcome, effectId: effect.effectId, status: 'prepared' };
    } else {
      // 醒不了就照实回 refused 和原因；这一拍照旧交给 tick 记一条被拒的记录，心跳页看得见。
      const refusal = controller.ticking ? null : controller.manualWakeRefusal?.() ?? null;
      outcome = { ...outcome, runId: `heartbeat:manual:${hash(idempotencyKey)}`,
        status: controller.ticking ? 'busy' : refusal ? 'refused' : 'accepted', accepted: !controller.ticking && !refusal,
        ...(refusal ? { reason: refusal } : {}) };
    }
    // One durable event is simultaneously the policy/release authorization and
    // idempotent reply. A lost response can never apply the action a second time.
    store.append('heartbeat_control_commit', { request, schedule, releaseEffectId, outcome }, { id: eventId, at: clock() });
    if (action === 'wake-now' && (outcome.accepted || outcome.status === 'refused')) {
      controller.tick({ manualId: outcome.runId }).catch(() => {
        try {
          store.append('heartbeat_control_dispatch_error', { runId: outcome.runId, code: 'wake_dispatch_failed' },
            { id: `${eventId}:dispatch-error`, at: clock() });
        } catch (_) { /* A failed journal already requires explicit reopen; never replay this wake. */ }
      });
    }
    return structuredClone(outcome);
  };
}

module.exports = { createHeartbeatControl };

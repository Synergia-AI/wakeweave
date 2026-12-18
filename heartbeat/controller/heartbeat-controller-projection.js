// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const C = require('../core/heartbeat-core');
const { applyMindRecord } = require('../mind/heartbeat-mind-delta');

const runIndexes = new WeakMap();
function findControllerRun(runs, runId) {
  let index = runIndexes.get(runs);
  if (!index) { index = { length: 0, byId: new Map() }; runIndexes.set(runs, index); }
  // Reducer-owned arrays only append; preserve find's first-match semantics.
  while (index.length < runs.length) {
    const run = runs[index.length++];
    if (!index.byId.has(run.runId)) index.byId.set(run.runId, run);
  }
  return index.byId.get(runId);
}

function initialControllerState() {
  return { schedule: null, mind: null, lastOwnerActivityAt: null, lastOwnerMessageAt: null,
    lastOwnerMessageSource: null, lastOwnerActivitySource: null, lastOwnerActivitySeq: null,
    clockObservedAt: null, clockRecovery: null, activeRun: null, runs: [], foregroundStarts: [], heldNotices: [] };
}
function usableControllerSnapshot(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)
      || Object.keys(initialControllerState()).some(key => !Object.hasOwn(state, key))) return false;
  const schedule = state.schedule, mind = state.mind;
  if (!schedule || !mind || !Array.isArray(state.runs) || !Array.isArray(state.foregroundStarts)
      || !Array.isArray(state.heldNotices) || !Array.isArray(mind.thoughts)
      || !Array.isArray(mind.appliedEvents) || !Array.isArray(mind.satisfiedEffects)
      || !Array.isArray(mind.feedbackSources) || !mind.drivers) return false;
  if (!Number.isSafeInteger(state.clockObservedAt) || state.clockObservedAt < 0
      || state.clockRecovery !== null && (!Number.isSafeInteger(state.clockRecovery.seq) || state.clockRecovery.seq < 1
        || !Number.isSafeInteger(state.clockRecovery.at) || state.clockRecovery.at < 0
        || !Number.isSafeInteger(state.clockRecovery.previousClockAt) || state.clockRecovery.previousClockAt < 0)) return false;
  if (![schedule.epochMs, schedule.intervalMs, schedule.revision, schedule.lastSlotIndex, mind.updatedAt]
      .every(value => Number.isSafeInteger(value) && value >= 0)
      || schedule.intervalMs === 0 || schedule.revision === 0 || typeof schedule.paused !== 'boolean') return false;
  return Object.keys(C.BASELINES).every(key => mind.drivers[key]
    && ['baseline', 'deviation', 'habit'].every(field => Number.isFinite(mind.drivers[key][field])));
}
function controllerState(records, state = initialControllerState()) {
  for (const { type, payload: p, at, seq } of records) {
    const observed = type === 'heartbeat_owner_activity' ? p.clockObservedAt ?? at : at;
    if (controllerTypes.includes(type) && type !== 'heartbeat_yield' && type !== 'heartbeat_held_notice') {
      state.clockObservedAt = Math.max(state.clockObservedAt ?? 0, observed);
    }
    if (type === 'heartbeat_init') { state.schedule = p.schedule; state.mind = p.mind; }
    else if (type === 'heartbeat_clock_recovered') {
      state.schedule = p.schedule; state.mind = p.mind; state.clockObservedAt = at;
      state.clockRecovery = { seq, at, previousClockAt: p.previousClockAt,
        previousOwnerMessageAt: p.previousOwnerMessageAt, previousOwnerActivityAt: p.previousOwnerActivityAt };
      Object.assign(state, p.activity);
    }
    else if (type === 'heartbeat_policy') state.schedule = p.schedule;
    else if (type === 'heartbeat_control_commit' && p.schedule) state.schedule = p.schedule;
    else if (type === 'heartbeat_owner_activity') {
      if (state.lastOwnerMessageAt == null || at >= state.lastOwnerMessageAt) {
        state.lastOwnerMessageAt = at; state.lastOwnerMessageSource = p.chatRef;
      }
      if (p.inActivityScope && (state.lastOwnerActivityAt == null || at >= state.lastOwnerActivityAt)) {
        state.lastOwnerActivityAt = at; state.lastOwnerActivitySource = p.chatRef;
      }
      if (p.inActivityScope) state.lastOwnerActivitySeq = seq;
    } else if (type === 'heartbeat_slot') {
      state.schedule = p.schedule;
      if (p.admitted) {
        state.activeRun = { runId: p.slotId, startedAt: at, yieldRequestedAt: null, status: 'running', unobservedSlots: p.unobservedSlots ?? null };
        state.runs.push(state.activeRun);
      } else state.runs.push({ runId: p.slotId, startedAt: at, status: 'skipped', reason: p.reason, unobservedSlots: p.unobservedSlots ?? null });
    } else if (type === 'heartbeat_execution_start') {
      const run = findControllerRun(state.runs, p.runId);
      if (run) run.executionStartedAt = at;
    } else if (type === 'heartbeat_yield') {
      if (state.activeRun?.runId === p.runId && state.activeRun.yieldRequestedAt == null) state.activeRun.yieldRequestedAt = at;
    } else if (type === 'heartbeat_end') {
      const run = findControllerRun(state.runs, p.runId);
      if (run) Object.assign(run, { status: p.status, endedAt: at, reason: p.reason, budget: p.budget ?? null });
      if (state.schedule?.activeRunId === p.runId) state.schedule.activeRunId = null;
      if (state.activeRun?.runId === p.runId) state.activeRun = null;
    } else if (type === 'heartbeat_mind') state.mind = applyMindRecord(state.mind, p);
    else if (type === 'heartbeat_foreground_start') state.foregroundStarts.push({ ...p, startedAt: at });
    else if (type === 'heartbeat_held_notice') state.heldNotices.push(p.effectId);
  }
  return state;
}
const controllerTypes = [
  'heartbeat_init', 'heartbeat_policy', 'heartbeat_control_commit', 'heartbeat_owner_activity',
  'heartbeat_slot', 'heartbeat_execution_start', 'heartbeat_yield', 'heartbeat_end',
  'heartbeat_mind', 'heartbeat_foreground_start', 'heartbeat_held_notice', 'heartbeat_clock_recovered',
];
const reduceControllerRecord = (state, record) => controllerState([record], state);

module.exports = { findControllerRun, initialControllerState, usableControllerSnapshot, controllerState,
  controllerTypes, reduceControllerRecord };

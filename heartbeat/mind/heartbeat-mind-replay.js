// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const C = require('../core/heartbeat-core');
const { reduceExperience } = require('../core/heartbeat-experience-reducer');

// Replay local, validated operations at their actual occurrence times. This
// function does not perform tools, publish drafts, or infer events from prose.
function orderedOperations(operations) {
  const unique = new Map();
  for (const operation of operations) {
    if (!operation || typeof operation.id !== 'string' || !operation.id.trim()
        || !Number.isSafeInteger(operation.order) || operation.order < 0) throw new Error('heartbeat_mind_operation_invalid');
    C.timestamp(operation.at);
    const prior = unique.get(operation.id);
    if (prior && JSON.stringify(prior) !== JSON.stringify(operation)) throw new Error('heartbeat_mind_operation_conflict');
    unique.set(operation.id, structuredClone(operation));
  }
  return [...unique.values()].sort((a, b) => a.at - b.at || a.order - b.order || a.id.localeCompare(b.id));
}
function replayPrefix(base, ordered, now, prior = null, track = false) {
  // 规则版本并进键：旧规则算出的前缀（含快照里存的）在规则改了以后一律作废，整段重算。
  const baseKey = track ? JSON.stringify({ rules: C.MIND_RULES_VERSION, base }) : null, keys = track ? ordered.map(operation => JSON.stringify(operation)) : [];
  const reuse = track && prior && prior.baseKey === baseKey && prior.keys.length <= keys.length
    && prior.keys.every((key, index) => key === keys[index]);
  let mind = structuredClone(reuse ? prior.mind : base);
  // Retest the complete temporal range even when its reducer prefix is reused.
  if (reuse && ordered.some(operation => operation.at > now)) throw new Error('heartbeat_mind_operation_in_future');
  for (const operation of ordered.slice(reuse ? prior.keys.length : 0)) {
    if (operation.at > now) throw new Error('heartbeat_mind_operation_in_future');
    if (operation.kind === 'experience') {
      if (typeof operation.turnId !== 'string' || !operation.turnId.trim()) throw new Error('heartbeat_mind_operation_invalid');
      // Every actual experience action advances time in its first core step.
      // Empty experiences still need their own advance to preserve chronology.
      const actions = operation.actions;
      mind = actions.stateDelta.length || actions.thoughtTouches.some(thought => thought.topicKeys.length)
          || (Array.isArray(actions.settleThoughts) && actions.settleThoughts.length)
        ? reduceExperience(mind, actions, operation.turnId, operation.at)
        : C.advanceMind(mind, operation.at);
    } else if (operation.kind === 'satisfaction') {
      mind = C.satisfyDrive(mind, operation.action, operation.at);
    } else if (operation.kind === 'impulse') {
      // 真实消息推动驱动时，规则上限随操作一起冻结。
      mind = C.applyImpulse(mind, operation.impulse, operation.at);
    } else if (operation.kind === 'adjust') {
      mind = C.applyAdjust(mind, operation.adjust, operation.at);
    } else throw new Error('heartbeat_mind_operation_kind_invalid');
  }
  return { baseKey, keys, mind };
}
function replayMind(base, operations, now) {
  C.timestamp(now);
  return C.advanceMind(replayPrefix(base, orderedOperations(operations), now).mind, now);
}
const storePrefixes = new WeakMap();
// Optional derived prefix, saved alongside the existing controller snapshot.
// Exact base/ordered-input keys are still checked by replayPrefix on every use.
function snapshotMindPrefix(store) {
  const prefix = storePrefixes.get(store);
  return prefix ? structuredClone(prefix) : null;
}
function restoreMindPrefix(store, prefix) {
  const mind = prefix?.mind;
  if (!prefix || typeof prefix.baseKey !== 'string' || !Array.isArray(prefix.keys)
      || prefix.keys.some(key => typeof key !== 'string') || !mind
      || !Number.isSafeInteger(mind.updatedAt) || mind.updatedAt < 0
      || !Array.isArray(mind.thoughts) || !Array.isArray(mind.appliedEvents)
      || !Array.isArray(mind.feedbackSources) || !Array.isArray(mind.satisfiedEffects)
      || !Object.keys(C.BASELINES).every(key => mind.drivers?.[key]
        && ['baseline', 'deviation', 'habit'].every(field => Number.isFinite(mind.drivers[key][field])))) return false;
  try {
    const last = JSON.parse(prefix.keys.at(-1) ?? prefix.baseKey);
    const actualAt = prefix.keys.length ? last.at : (last.base ?? last).updatedAt;
    if (mind.updatedAt !== actualAt) return false;
  } catch (_) { return false; }
  storePrefixes.set(store, structuredClone(prefix));
  return true;
}
function replayJournalMind(records, operation, now) {
  const initial = records.find(record => record.type === 'heartbeat_init');
  if (!initial) throw new Error('heartbeat_mind_initial_missing');
  let base = initial.payload.mind;
  let operations = [];
  for (const record of records) {
    if (record.type === 'heartbeat_clock_recovered') { base = record.payload.mind; operations = []; continue; }
    if (record.type !== 'heartbeat_mind') continue;
    if (record.payload.operation) operations.push(record.payload.operation);
    else {
      // An opaque older/custom reducer is an authoritative checkpoint. Never
      // discard it or pretend its lost operation can be inferred from prose.
      base = record.payload.mind;
      operations = [];
    }
  }
  if (operation.at < base.updatedAt) throw new Error('heartbeat_mind_legacy_checkpoint_requires_reconciliation');
  return replayMind(base, [...operations, operation], now);
}
// Keep the same causal replay, but retain only its actual inputs in a derived
// incremental projection. Full snapshots and engineering receipts stay in the
// original journal; an opaque reducer still resets the authoritative base.
function reduceMindInputs(state, record) {
  if (record.type === 'heartbeat_init' && !state.initialFound) {
    state.initialFound = true; state.initialMind = record.payload.mind;
  } else if (record.type === 'heartbeat_clock_recovered') {
    state.hasCheckpoint = true; state.checkpoint = record.payload.mind; state.operations = [];
  } else if (record.type === 'heartbeat_mind') {
    if (record.payload.operation) state.operations.push(record.payload.operation);
    else { state.hasCheckpoint = true; state.checkpoint = record.payload.mind; state.operations = []; }
  }
  return state;
}
function replayStoreMind(store, operation, now) {
  if (typeof store.project !== 'function') return replayJournalMind(
    store.entries({ types: ['heartbeat_init', 'heartbeat_mind', 'heartbeat_clock_recovered'] }), operation, now);
  const inputs = store.project(reduceMindInputs,
    { initialFound: false, initialMind: null, hasCheckpoint: false, checkpoint: null, operations: [] },
    { types: ['heartbeat_init', 'heartbeat_mind', 'heartbeat_clock_recovered'] });
  if (!inputs.initialFound) throw new Error('heartbeat_mind_initial_missing');
  const base = inputs.hasCheckpoint ? inputs.checkpoint : inputs.initialMind;
  if (operation.at < base.updatedAt) throw new Error('heartbeat_mind_legacy_checkpoint_requires_reconciliation');
  C.timestamp(now);
  const prefix = replayPrefix(base, orderedOperations([...inputs.operations, operation]), now, storePrefixes.get(store), true);
  // Cache the state at the last actual operation, never the later display-time
  // decay. A disappeared, reordered or changed input forces a full replay.
  const result = C.advanceMind(prefix.mind, now);
  storePrefixes.set(store, prefix);
  return result;
}
module.exports = { replayMind, replayJournalMind, replayStoreMind, snapshotMindPrefix, restoreMindPrefix };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const C = require('../core/heartbeat-core');
const { findControllerRun } = require('./heartbeat-controller');
const { readMindStates } = require('../mind/heartbeat-mind-delta');
const { readMindDrivers } = require('../mind/heartbeat-mind-drivers');

const emptyForegroundSummary = () => ({ latest: null, maxWaitMs: null, maxHeartbeatWaitMs: null,
  samples: 0, firstObservedAt: null, overrunCount: 0 });
function reduceForegroundSummary(state, record) {
  const item = { ...record.payload, startedAt: record.at };
  state.maxWaitMs = state.samples ? Math.max(state.maxWaitMs, item.waitMs) : item.waitMs;
  state.maxHeartbeatWaitMs = state.samples ? Math.max(state.maxHeartbeatWaitMs, item.heartbeatWaitMs) : item.heartbeatWaitMs;
  if (!state.samples) state.firstObservedAt = item.startedAt;
  state.samples++;
  if (item.exceededYieldTarget) state.overrunCount++;
  state.latest = item;
  return state;
}

function usageSummary(records) {
  const fields = ['promptTokens', 'completionTokens', 'cachedTokens', 'cost'];
  return { scope: 'accepted_causally_attributed_responses', unrecordedAttempts: null, responses: records.length, ...Object.fromEntries(fields.map(field => {
    const values = records.map(record => record.payload.usage?.[field]);
    const known = values.filter(value => typeof value === 'number' && Number.isFinite(value));
    return [field, { recorded: known.length ? known.reduce((sum, value) => sum + value, 0) : null,
      missingResponses: values.length - known.length }];
  })) };
}

const ALARM_DIAGNOSTIC_TYPES = Object.freeze(['heartbeat_alarm_set', 'heartbeat_alarm_fire', 'heartbeat_alarm_close',
  'heartbeat_pursuit_start', 'heartbeat_pursuit_chase', 'heartbeat_pursuit_end']);
const emptyAlarmDiagnostics = () => ({ alarms: {}, pursuits: {} });
function reduceAlarmDiagnostics(state, record) {
  const p = record.payload ?? {};
  if (record.type === 'heartbeat_alarm_set' && typeof p.alarmId === 'string') {
    state.alarms[p.alarmId] = { alarmId: p.alarmId, setAt: record.at, setSeq: record.seq,
      dueAt: p.dueAt ?? null, minutes: p.minutes ?? null, why: p.why ?? '', by: p.by ?? null,
      fires: [], closed: null };
  } else if (record.type === 'heartbeat_alarm_fire' && typeof p.alarmId === 'string') {
    const alarm = state.alarms[p.alarmId] ?? (state.alarms[p.alarmId] = { alarmId: p.alarmId, setAt: null,
      setSeq: null, dueAt: null, minutes: null, why: '', by: null, fires: [], closed: null });
    alarm.fires.push({ runId: p.runId ?? null, at: record.at, seq: record.seq });
  } else if (record.type === 'heartbeat_alarm_close' && typeof p.alarmId === 'string') {
    const alarm = state.alarms[p.alarmId] ?? (state.alarms[p.alarmId] = { alarmId: p.alarmId, setAt: null,
      setSeq: null, dueAt: null, minutes: null, why: '', by: null, fires: [], closed: null });
    alarm.closed = { at: record.at, seq: record.seq, reason: p.reason ?? null,
      replyAt: p.replyAt ?? null, replyChatRef: p.replyChatRef ?? null, pursuitId: p.pursuitId ?? null,
      status: p.status ?? null, by: p.by ?? null };
  } else if (record.type === 'heartbeat_pursuit_start' && typeof p.pursuitId === 'string') {
    state.pursuits[p.pursuitId] = { pursuitId: p.pursuitId, alarmId: p.alarmId ?? null, why: p.why ?? '',
      setAt: p.setAt ?? null, letterAt: p.letterAt ?? null, startedAt: record.at, startSeq: record.seq,
      origin: p.origin ?? 'alarm', sourceRunId: p.sourceRunId ?? null, by: p.by ?? null, chases: [], ended: null };
  } else if (record.type === 'heartbeat_pursuit_chase' && typeof p.pursuitId === 'string') {
    const pursuit = state.pursuits[p.pursuitId] ?? (state.pursuits[p.pursuitId] = { pursuitId: p.pursuitId,
      alarmId: null, why: '', setAt: null, letterAt: null, startedAt: null, startSeq: null,
      origin: null, sourceRunId: null, by: null, chases: [], ended: null });
    pursuit.chases.push({ n: p.n ?? null, runId: p.runId ?? null, at: record.at, seq: record.seq });
  } else if (record.type === 'heartbeat_pursuit_end' && typeof p.pursuitId === 'string') {
    const pursuit = state.pursuits[p.pursuitId] ?? (state.pursuits[p.pursuitId] = { pursuitId: p.pursuitId,
      alarmId: null, why: '', setAt: null, letterAt: null, startedAt: null, startSeq: null,
      origin: null, sourceRunId: null, by: null, chases: [], ended: null });
    pursuit.ended = { at: record.at, seq: record.seq, reason: p.reason ?? null,
      replyAt: p.replyAt ?? null, replyChatRef: p.replyChatRef ?? null, chases: p.chases ?? null };
  }
  return state;
}
function alarmDiagnostics(store) {
  return store.project(reduceAlarmDiagnostics, emptyAlarmDiagnostics(), { types: ALARM_DIAGNOSTIC_TYPES,
    select: state => {
      const alarms = Object.values(state.alarms);
      const pursuits = Object.values(state.pursuits);
      const newest = (a, b) => (b.ended?.at ?? b.closed?.at ?? b.startedAt ?? b.setAt ?? 0)
        - (a.ended?.at ?? a.closed?.at ?? a.startedAt ?? a.setAt ?? 0);
      return {
        open: alarms.filter(item => !item.closed).sort((a, b) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity)),
        pursuit: pursuits.filter(item => !item.ended).sort(newest)[0] ?? null,
        recentAlarms: alarms.filter(item => item.closed).sort(newest).slice(0, 8),
        recentPursuits: pursuits.filter(item => item.ended).sort(newest).slice(0, 8),
      };
    } });
}

// A page pins its high-water mark. New slots cannot shift an already-issued
// history cursor; ordering uses durable sequence, never potentially skewed time.
function page(records, { cursor = null, limit = 30 } = {}, kind, lastSeq) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error('heartbeat_page_limit_invalid');
  let snapshotSeq = lastSeq, before = lastSeq + 1;
  if (cursor !== null) {
    try {
      const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
      if (parsed.kind !== kind || !Number.isSafeInteger(parsed.snapshotSeq) || parsed.snapshotSeq < 0
          || parsed.snapshotSeq > lastSeq || !Number.isSafeInteger(parsed.before)
          || parsed.before <= 0 || parsed.before > parsed.snapshotSeq + 1) throw new Error();
      ({ snapshotSeq, before } = parsed);
    } catch (_) { throw new Error('heartbeat_cursor_invalid'); }
  }
  const selected = typeof records === 'function' ? records({ before, limit: limit + 1 })
    : records.filter(record => record.seq <= snapshotSeq && record.seq < before).sort((a, b) => b.seq - a.seq);
  const items = selected.slice(0, limit);
  return { items, snapshotSeq, nextCursor: selected.length > items.length
    ? Buffer.from(JSON.stringify({ kind, snapshotSeq, before: items.at(-1).seq })).toString('base64url') : null };
}

function createHeartbeatDiagnostics({ store, controller, publication, policy, queueState, clock = Date.now, loadedVersion = null, activityStatus = () => ({ available: true, code: null }) }) {
  const envelope = data => {
    if (store.available === false) throw new Error('heartbeat_journal_requires_reopen');
    return { schemaVersion: 1, revision: controller.state(state => state.schedule.revision),
      serverNow: clock(), lastSeq: store.lastSeq, data };
  };
  function run(runId) {
    const { base, foregroundStarts } = controller.state(state => {
      const base = findControllerRun(state.runs, runId);
      return { base, foregroundStarts: base ? state.foregroundStarts.filter(item => item.receivedAt >= base.startedAt
        && (base.endedAt == null || item.receivedAt <= base.endedAt)) : [] };
    });
    if (!base) throw new Error('heartbeat_run_not_found');
    const selected = store.entries({ runId });
    const modelStart = selected.find(record => record.type === 'heartbeat_model_start');
    const queueStart = selected.find(record => record.type === 'heartbeat_execution_start');
    const budget = controller.budgetSnapshot(runId);
    const effects = publication.state(state => [...state.effects.values()].filter(effect => effect.turnId === runId));
    const toolReceipts = [...new Map(selected.filter(record => record.type === 'heartbeat_tool_receipt').map(record =>
      [record.payload.receiptId, { receiptId: record.payload.receiptId, tool: record.payload.tool,
        status: record.payload.phase, at: record.at, evidence: record.payload.evidence ?? null }])).values()];
    const receiptById = new Map(toolReceipts.map(receipt => [receipt.receiptId, receipt]));
    const recoveryErrors = store.entries({ types: ['heartbeat_tool_recovery_error'] })
      .filter(record => receiptById.has(record.payload.receiptId)).map(record => ({ seq: record.seq, at: record.at,
        ...record.payload, resolved: receiptById.get(record.payload.receiptId).status === 'completed' }));
    const provider = selected.filter(record => record.type === 'heartbeat_provider_result');
    const errors = selected.filter(record => record.type === 'heartbeat_execution_error').map(record => record.payload);
    const authored = selected.find(record => record.type === 'heartbeat_authored')?.payload.actions ?? null;
    const reminder = selected.find(record => record.type === 'heartbeat_reminder_decision');
    return { ...base, admittedAt: base.status === 'skipped' ? null : base.startedAt,
      startedAt: modelStart?.at ?? null, slotObservedAt: base.startedAt,
      queueStartedAt: queueStart?.at ?? null, budget,
      budgetDeadline: queueStart ? queueStart.at + C.DEFAULTS.autonomousBudgetMs : modelStart ? base.startedAt + C.DEFAULTS.autonomousBudgetMs : null,
      budgetDeadlineBasis: queueStart ? 'wall_reference_only' : modelStart ? 'legacy_wall' : null,
      stepDeadline: base.yieldRequestedAt == null ? null : base.yieldRequestedAt + C.DEFAULTS.yieldStepMs,
      timeContextSnapshot: selected.filter(record => record.type === 'heartbeat_request_time').map(record => ({ at: record.at, ...record.payload.clock })),
      toolReceipts, recoveryErrors, artifactRefs: selected.filter(record => record.type === 'artifact_result').map(record => record.payload.manifest?.artifactRef).filter(Boolean),
      deliveryEffects: effects, publicationPlanId: effects.length ? runId : null,
      authored, intent: effects.map(effect => ({ effectId: effect.effectId, chatRef: effect.chatRef, drive: effect.drive })),
      sourceRefs: [...new Set([runId, ...toolReceipts.map(item => item.receiptId)])],
      providerTransport: { scope: 'observed_provider_http_starts_and_headers_only',
        events: selected.filter(record => record.type === 'heartbeat_provider_transport').map(record => ({ at: record.at, ...record.payload })),
        limitation: '记录已接线的主请求、签名兼容重试与后台请求；旧版本历史可能缺项。HTTP头到达不等于正文完整或模型接受，用量未知不补零。' },
      contractCandidates: selected.filter(record => record.type === 'heartbeat_contract_candidate')
        .map(record => ({ seq: record.seq, at: record.at, ...record.payload })),
      reminderDecision: reminder ? { seq: reminder.seq, at: reminder.at, ...reminder.payload } : null,
      usage: usageSummary(provider), outputRoutes: provider.map(record => record.payload.route),
      error: errors.length ? errors : null,
      foregroundStarts,
    };
  }
  function status() {
    const state = controller.state(value => {
      const { runs, foregroundStarts, ...current } = value;
      return { ...current, lastRunId: runs.at(-1)?.runId ?? null };
    });
    const foregroundSummary = typeof store.project === 'function'
      ? store.project(reduceForegroundSummary, emptyForegroundSummary(), { types: ['heartbeat_foreground_start'] })
      : store.entries({ types: ['heartbeat_foreground_start'] }).reduce(reduceForegroundSummary, emptyForegroundSummary());
    const next = state.schedule.epochMs + (state.schedule.lastSlotIndex + 1) * state.schedule.intervalMs;
    const queue = queueState();
    const emergencyOff = controller.offStatus();
    return envelope({ enabled: true, effectiveEnabled: !state.schedule.paused && emergencyOff.available && !emergencyOff.off && activityStatus().available !== false, paused: state.schedule.paused,
      off: emergencyOff.off, emergencyOff, schedule: state.schedule, nextDueAt: Number.isSafeInteger(next) ? next : null,
      nextDueOutOfRange: !Number.isSafeInteger(next), clock: C.wakeClock(clock(), state.lastOwnerMessageAt, state.lastOwnerMessageSource),
      activity: { ...policy.activityClock({ now: clock(), lastOwnerActivityAt: state.lastOwnerActivityAt,
        lastOwnerActivitySource: state.lastOwnerActivitySource, lastOwnerActivitySeq: state.lastOwnerActivitySeq }),
        sourceAvailability: activityStatus() },
      activeRun: state.activeRun ? run(state.activeRun.runId) : null, mind: state.mind,
      clockRecovery: state.clockRecovery,
      foreground: { pending: !!queue.foregroundPending, running: !!queue.foregroundRunning,
        pendingWaitMs: queue.pendingForegroundWaitMs ?? null, pendingOwnerCount: queue.pendingOwnerCount ?? null,
        pendingOwnerSince: queue.pendingOwnerSince ?? null, pendingMeasuredAt: queue.pendingMeasuredAt ?? null,
        pendingClockAnomaly: queue.pendingClockAnomaly ?? null,
        ...foregroundSummary },
      held: publication.held().map(effect => ({ ...effect, noticed: state.heldNotices.includes(effect.effectId) })),
      unpublishedDrafts: store.entries({ types: ['foreground_unpublished_drafts'] }).map(record => ({
        ...record.payload, recordedAt: record.at, sourceSeq: record.seq, sourceId: record.id,
      })),
      alarms: alarmDiagnostics(store),
      lastRun: state.lastRunId !== null ? run(state.lastRunId) : null,
      groupGateMode: policy.roster.groupGateMode, activityGroups: policy.roster.activityGroups,
      heartbeatTargets: policy.roster.heartbeatTargets, foregroundTargets: policy.roster.foregroundTargets,
      rosterRevision: policy.roster.rosterRevision, loadedVersion: loadedVersion === null ? null : structuredClone(loadedVersion), runtimeVersion: process.version });
  }
  function runs(options) {
    const result = page(selection => store.pageEntries({ type: 'heartbeat_slot', ...selection }), options, 'runs', store.lastSeq);
    return envelope({ ...result, items: result.items.map(record => ({ seq: record.seq, ...run(record.payload.slotId) })) });
  }
  function stateHistory({ from = 0, to = clock(), fields = null, ...options } = {}) {
    C.timestamp(from); C.timestamp(to);
    if (from > to) throw new Error('heartbeat_state_range_invalid');
    if (fields !== null && fields !== 'drivers') throw new Error('heartbeat_state_fields_invalid');
    const result = page(selection => ['heartbeat_init', 'heartbeat_mind', 'heartbeat_clock_recovered']
      .flatMap(type => store.pageEntries({ type, from, to, ...selection }))
      .sort((a, b) => b.seq - a.seq).slice(0, selection.limit), options, 'state', store.lastSeq);
    if (fields === 'drivers') {
      // 心跳值的轻量读取只返回九维及对应时刻，
      // 形状跟记忆服务原来自己裁的一样。先查九维序列，查不到的才还原整份脑子；一页从约 38MB 降到约 73KB。
      const drivers = readMindDrivers(store, result.items.map(record => record.seq));
      return envelope({ ...result, gap: result.items.length === 0, fields: 'drivers', items: result.items.map(record => ({ seq: record.seq,
        at: record.at, sourceId: record.payload.sourceId ?? null, mind: drivers.get(record.seq) })) });
    }
    const states = readMindStates(store, result.items.map(record => record.seq));
    return envelope({ ...result, gap: result.items.length === 0, items: result.items.map(record => ({ seq: record.seq, at: record.at,
      sourceId: record.payload.sourceId ?? null, mind: states.get(record.seq) })) });
  }
  return { envelope, status, runs, run: runId => envelope(run(runId)), stateHistory,
    targets: () => envelope({ heartbeat: policy.modelTargets('heartbeat'), foreground: policy.modelTargets('foreground'),
      activityGroups: policy.roster.activityGroups, personToChats: policy.roster.personToChats }) };
}

module.exports = { alarmDiagnostics, createHeartbeatDiagnostics, usageSummary };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { performance } = require('node:perf_hooks');
const C = require('../core/heartbeat-core');
const path = require('node:path');
const { readSnapshot, writeSnapshot } = require('./heartbeat-snapshot');
const { replayStoreMind, snapshotMindPrefix, restoreMindPrefix } = require('../mind/heartbeat-mind-replay');
const fs = require('node:fs');
const { isBurstRun } = require('../burst/heartbeat-burst');
const { makeMindDelta, noteMindWritten, persistMindTail } = require('../mind/heartbeat-mind-delta');
const { appendMindDrivers } = require('../mind/heartbeat-mind-drivers');
const { reduceControllerRecord, initialControllerState,
  controllerTypes, usableControllerSnapshot,
  controllerState, findControllerRun } = require('./heartbeat-controller-projection');

const controllerSnapshotVersion = 'controller-v2-clock-frame';
// 驱动力连发那一拍从开写算起，写了这么久还没完、人类又说话了，就让人类先。
const BURST_STUCK_YIELD_MS = 2 * 60 * 1000;

class HeartbeatController {
  constructor({ store, policy, publication, ownerIds, directory, queueState, runExclusive,
    execute, syncActivity = () => true, clock = Date.now, monotonicClock = () => performance.now(), intervalMs = C.DEFAULTS.intervalMs,
    burst = null, alarm = null, burstYieldAfterMs = BURST_STUCK_YIELD_MS }) {
    if (!store || !policy || !publication || !Array.isArray(ownerIds) || !ownerIds.length
        || typeof queueState !== 'function' || typeof runExclusive !== 'function' || typeof execute !== 'function') {
      throw new Error('Heartbeat controller requires existing engine queue and execution adapters');
    }
    Object.assign(this, { store, policy, publication, queueState, runExclusive, execute, syncActivity, clock, monotonicClock });
    // 连发工厂从这里取得控制器，避免两边循环依赖。
    this.burst = typeof burst === 'function' ? burst(this) : burst;
    // 闹钟和后续追问工厂也由这里注入控制器。
    this.alarm = typeof alarm === 'function' ? alarm(this) : alarm;
    this.ownerIds = new Set(ownerIds.map(String));
    this.burstYieldAfterMs = burstYieldAfterMs;
    this.burstYieldTimer = null;
    this.offFile = path.join(directory || store.directory, 'heartbeat.off');
    this.runtime = null;
    this.ticking = false;
    this.timer = null;
    this.offObservation = this.store.entries({ types: ['heartbeat_emergency_off_status'] }).at(-1)?.payload ?? null;
    if (!this.state(state => state.schedule)) {
      const now = clock();
      store.append('heartbeat_init', { schedule: C.createSchedule(now, intervalMs), mind: C.createMind(now) },
        { id: 'heartbeat:init', at: now });
    }
    const orphan = this.state(state => state.activeRun);
    if (orphan) {
      // Never resume a half-executed model run. Publication recovery is separate.
      store.append('heartbeat_end', { runId: orphan.runId, status: 'interrupted', reason: 'engine_restarted' },
        { id: `${orphan.runId}:end`, at: clock() });
    }
    this.recoverClock();
    this.consumeOfflineSlots();
  }
  recoverClock() {
    const now = C.timestamp(this.clock());
    const previous = Math.max(this.lastClockAt ?? 0, this.state(state => state.clockObservedAt) ?? 0);
    if (now >= previous) { this.lastClockAt = now; return false; }
    const state = this.state();
    const observations = this.store.entries({ types: ['heartbeat_owner_activity'] });
    const valid = observations.filter(record => record.at <= now);
    const latest = records => records.reduce((best, record) => !best || record.at >= best.at ? record : best, null);
    const message = latest(valid), activity = latest(valid.filter(record => record.payload.inActivityScope));
    // A new clock frame preserves earned values, identifiers and all originals.
    // It does not reverse the decay already committed under the old clock.
    const schedule = { ...state.schedule, epochMs: now, lastSlotIndex: 0, revision: state.schedule.revision + 1 };
    const mind = { ...state.mind, updatedAt: now };
    this.store.append('heartbeat_clock_recovered', { previousClockAt: previous,
      previousOwnerMessageAt: state.lastOwnerMessageAt, previousOwnerActivityAt: state.lastOwnerActivityAt,
      schedule, mind, activity: { lastOwnerMessageAt: message?.at ?? null,
        lastOwnerMessageSource: message?.payload.chatRef ?? null, lastOwnerActivityAt: activity?.at ?? null,
        lastOwnerActivitySource: activity?.payload.chatRef ?? null, lastOwnerActivitySeq: state.lastOwnerActivitySeq } },
    { id: `heartbeat:clock-recovery:${this.store.lastSeq + 1}`, at: now });
    this.lastClockAt = now;
    if (this.runtime) {
      this.runtime.clockRecovered = true;
      this.runtime.readAbort.abort(new Error('heartbeat_clock_recovered'));
    }
    return true;
  }
  consumeOfflineSlots() {
    const { schedule } = this.state(state => ({ schedule: state.schedule })), now = this.clock();
    C.timestamp(now);
    if (now < schedule.epochMs) return;
    const index = Math.floor((now - schedule.epochMs) / schedule.intervalMs);
    if (index <= schedule.lastSlotIndex) return;
    const slotId = `heartbeat:${schedule.revision}:${schedule.epochMs}:${index}`;
    // A bounded range, including the latest overdue slot, records absence of
    // a scheduler. No model run, artificial owner activity or new epoch.
    this.store.append('heartbeat_slot', { schedule: { ...schedule, lastSlotIndex: index }, slotId,
      admitted: false, reason: 'missed_offline', unobservedSlots: {
        reason: 'missed_offline', count: index - schedule.lastSlotIndex,
        revision: schedule.revision, epochMs: schedule.epochMs, intervalMs: schedule.intervalMs,
        firstIndex: schedule.lastSlotIndex + 1, lastIndex: index,
      } }, { id: `${slotId}:slot`, at: now });
  }
  state(select = value => value) {
    // These are the existing reducer's inputs, not a reduced model history.
    // Full engineering originals remain available through the default entries().
    if (typeof this.store.project === 'function') return this.store.project(reduceControllerRecord,
      initialControllerState(), { types: controllerTypes, select, restore: () => {
        const saved = readSnapshot(this.store.directory, { key: 'controller', version: controllerSnapshotVersion,
          boundaryMatches: boundary => boundary.seq === 0 ? boundary.hash === null
            : this.store.records[boundary.seq - 1]?.hash === boundary.hash });
        if (!saved) return null;
        const { state, activeRunIndex } = saved.state;
        if (!usableControllerSnapshot(state) || !Number.isSafeInteger(activeRunIndex)
            || activeRunIndex < -1 || activeRunIndex >= state.runs.length) return null;
        if (state.activeRun === null) { if (activeRunIndex !== -1) return null; }
        else {
          if (activeRunIndex < 0 || JSON.stringify(state.activeRun) !== JSON.stringify(state.runs[activeRunIndex])) return null;
          state.activeRun = state.runs[activeRunIndex];
        }
        restoreMindPrefix(this.store, saved.state.mindReplayPrefix);
        return { seq: saved.boundary.seq, state };
      } });
    return select(controllerState(this.store.entries({ types: controllerTypes })));
  }
  offStatus() {
    let next;
    try { fs.lstatSync(this.offFile); next = { available: true, off: true, code: null }; }
    catch (error) {
      next = error.code === 'ENOENT' ? { available: true, off: false, code: null }
        : { available: false, off: null, code: 'emergency_off_unavailable' };
    }
    const previous = this.offObservation;
    // Healthy reads need no per-tick writes. Persist failure transitions and
    // recovery; never copy a filesystem exception (paths/credentials) into API.
    if ((!next.available || previous?.available === false) && JSON.stringify(previous) !== JSON.stringify(next)) {
      try {
        this.store.append('heartbeat_emergency_off_status', next,
          { id: `heartbeat:emergency-off-status:${this.store.lastSeq + 1}`, at: this.clock() });
      } catch (_) {
        return { available: false, off: null, code: 'emergency_off_unavailable', journalAvailable: false };
      }
    }
    this.offObservation = next;
    return { ...next };
  }
  off() {
    const status = this.offStatus();
    return !status.available || status.off;
  }
  revise({ intervalMs, paused, expectedRevision }) {
    this.recoverClock();
    const current = this.state(state => state.schedule);
    const schedule = C.reviseSchedule(current, { now: this.clock(), intervalMs, paused, expectedRevision });
    if (schedule.revision !== current.revision) this.store.append('heartbeat_policy', { schedule },
      { id: `heartbeat:policy:${schedule.revision}`, at: this.clock() });
    return schedule;
  }
  observeOwner({ updateId, senderId, senderIsBot, chatId, observedAt = this.clock(), edited = false }) {
    if (!this.ownerIds.has(String(senderId)) || senderIsBot !== false) return { recorded: false };
    if (!Number.isSafeInteger(updateId) || updateId < 0) throw new Error('Invalid Telegram activity updateId');
    C.timestamp(observedAt);
    this.recoverClock();
    const id = `heartbeat:owner:update:${updateId}`;
    const prior = this.store.get(id);
    if (prior) return { recorded: true, replayed: true, observedAt: prior.at };
    const chatRef = this.policy.activityRef(chatId);
    // Ingress is the authenticated bridge; never derive sender identity from model text.
    this.store.append('heartbeat_owner_activity', { updateId, chatRef, inActivityScope: chatRef !== null, clockObservedAt: this.clock(),
      ...(edited === true ? { edited: true } : {}) }, { id, at: observedAt });
    const active = this.state(state => state.activeRun);
    // 连发平时独占这几拍。单拍推理达到两分钟且用户直接回应时，让位给前台，避免私聊长时间排队。
    // 私聊回应在这里处理，群里的回复、提及或点名交给 ownerAddressedInGroup。
    // 用户在群里与其他成员交谈时仍记录活动和九维变化，正在写的信继续处理。
    if (chatRef === 'owner_dm' && edited !== true && active && active.yieldRequestedAt == null) {
      if (isBurstRun(active.runId)) this.yieldBurstWhenStuck(active, id, observedAt);
      else this.yieldActive(active, id, observedAt);
    }
    return { recorded: true, replayed: false, observedAt, inActivityScope: chatRef !== null };
  }
  // 连发那一拍从开写算满 burstYieldAfterMs 才让路；用户说话时还没满，就等到满的那一刻再让，
  // 那一拍要是在这之前写完了，就不让。让掉的那一拍过一分钟按同一个拍号重写，这一轮不少一条。
  yieldBurstWhenStuck(active, activityEventId, at) {
    const since = this.state(state => findControllerRun(state.runs, active.runId)?.executionStartedAt)
      ?? active.startedAt ?? at;
    const waitMs = since + this.burstYieldAfterMs - at;
    if (waitMs <= 0) { this.yieldActive(active, activityEventId, at); return; }
    if (this.burstYieldTimer?.runId === active.runId) return;
    clearTimeout(this.burstYieldTimer?.handle);
    const handle = setTimeout(() => {
      this.burstYieldTimer = null;
      const current = this.state(state => state.activeRun);
      if (current?.runId === active.runId && current.yieldRequestedAt == null) {
        this.yieldActive(current, activityEventId, this.clock());
      }
    }, waitMs);
    handle.unref?.();
    this.burstYieldTimer = { runId: active.runId, handle };
  }
  yieldActive(active, activityEventId, at) {
    this.store.append('heartbeat_yield', { runId: active.runId, activityEventId },
      { id: `${active.runId}:yield`, at });
    if (this.runtime?.runId === active.runId) {
      this.runtime.yieldRequestedAt = at;
      // Only provider/read adapters receive this signal; atomic writes must not.
      this.runtime.readAbort.abort(new Error('heartbeat_owner_returned'));
    }
  }
  // 群里的回复、提及和正文点名角色均视作定向回应。
  // 普通心跳和闹钟直接让路；驱动力连发保留原来的“写满两分钟”界线。
  ownerAddressedInGroup(activityEventId, at = this.clock()) {
    const active = this.state(state => state.activeRun);
    if (!active || active.yieldRequestedAt != null) return false;
    if (isBurstRun(active.runId)) this.yieldBurstWhenStuck(active, activityEventId, at);
    else this.yieldActive(active, activityEventId, at);
    return true;
  }
  foregroundStarted({ turnId, activityUpdateId = null, receivedAt }) {
    C.timestamp(receivedAt);
    const id = `heartbeat:foreground:${turnId}:start`;
    const prior = this.store.get(id);
    if (prior) {
      // A durable causal turn records its first observation, not a new wallclock
      // measurement on each replay. Conflicting causal metadata still fails.
      if (prior.type !== 'heartbeat_foreground_start' || prior.payload.turnId !== turnId
          || prior.payload.activityUpdateId !== activityUpdateId || prior.payload.receivedAt !== receivedAt) {
        throw new Error('heartbeat_event_conflict');
      }
      return prior;
    }
    const now = this.clock();
    const run = this.state(state => state.runs.findLast(r => r.yieldRequestedAt != null && r.yieldRequestedAt <= now));
    const heartbeatWaitMs = run ? Math.max(0, Math.min(now, run.endedAt ?? now) - Math.max(receivedAt, run.yieldRequestedAt)) : 0;
    return this.store.append('heartbeat_foreground_start', { turnId, activityUpdateId, receivedAt,
      waitMs: Math.max(0, now - receivedAt), heartbeatWaitMs,
      exceededYieldTarget: heartbeatWaitMs > C.DEFAULTS.yieldStepMs + C.DEFAULTS.yieldGraceMs },
    { id, at: now });
  }
  heldTail() {
    const notices = new Set(this.state(state => state.heldNotices));
    return this.publication.held().filter(e => !notices.has(e.effectId)).map(e => ({
      effectId: e.effectId, chatRef: e.chatRef, text: e.text, notice: '有一份写给她但没发出的东西',
    }));
  }
  commitHeldNotices(turnId, effectIds) {
    for (const effectId of effectIds) {
      const id = `heartbeat:held:${effectId}:notice`;
      if (!this.store.get(id)) this.store.append('heartbeat_held_notice', { turnId, effectId }, { id, at: this.clock() });
    }
  }
  updateMind(sourceId, reducer, operation = null) {
    this.recoverClock();
    if (this.store.get(`heartbeat:mind:${sourceId}`)) return this.state(state => state.mind);
    const savedOperation = operation === null ? null : { ...structuredClone(operation), id: sourceId };
    if (savedOperation !== null) {
      C.timestamp(savedOperation.at);
      const recovery = this.state(state => state.clockRecovery), now = this.clock();
      if (recovery && (savedOperation.at < recovery.at || savedOperation.at > now)) {
        savedOperation.originalAt = savedOperation.at; savedOperation.at = now;
        savedOperation.clockRecoverySeq = recovery.seq;
      }
      if (!['experience', 'satisfaction', 'impulse', 'adjust'].includes(savedOperation.kind)
          || !Number.isSafeInteger(savedOperation.order) || savedOperation.order < 0) throw new Error('heartbeat_mind_operation_invalid');
    }
    const mind = savedOperation ? replayStoreMind(this.store, savedOperation, this.clock())
      : reducer(C.advanceMind(this.state(state => state.mind), this.clock()));
    // 账本目录里开了 ledger-v2 才写差量第 2 版（只记变了的字段）；读两版一直都支持
    const deltaVersion = this.store.ledgerV2?.() ? 2 : 1;
    const delta = savedOperation ? this.state(state => makeMindDelta(state.mind, mind, { version: deltaVersion })) : null;
    const result = delta && Buffer.byteLength(JSON.stringify(delta)) < Buffer.byteLength(JSON.stringify(mind)) ? { mindDelta: delta } : { mind };
    const record = this.store.append('heartbeat_mind', { sourceId, ...result, ...(savedOperation ? { operation: savedOperation } : {}) },
      { id: `heartbeat:mind:${sourceId}`, at: this.clock() });
    // 心跳记录落盘后通知历史还原模块，用于停机保存尾点和定期保存检查点。通知不再读账本，也不向调用方抛错。
    noteMindWritten(this.store, record.seq, mind);
    // 当前轮的九维值另外派生一行，曲线无需重放。只写与记录一致的值，且不读账本或抛错。
    appendMindDrivers(this.store, record.seq, mind);
    return mind;
  }
  budgetSnapshot(runId) {
    const runtime = this.runtime;
    if (runtime?.runId !== runId) return this.state(state => findControllerRun(state.runs, runId)?.budget ?? null);
    if (runtime.startedMonotonic === null) return null;
    const elapsedMs = Math.max(0, Math.floor(this.monotonicClock() - runtime.startedMonotonic));
    return { basis: 'monotonic', budgetMs: C.DEFAULTS.autonomousBudgetMs, elapsedMs,
      remainingMs: Math.max(0, C.DEFAULTS.autonomousBudgetMs - elapsedMs),
      overrunMs: Math.max(0, elapsedMs - C.DEFAULTS.autonomousBudgetMs),
      queueStartedAt: runtime.startedAt, measuredAt: this.clock() };
  }
  // 「立即醒来」原来不管醒不醒得了都回 accepted。按 tick 里手动醒来同一套门先算一遍，
  // 醒不了就把原因交回去（急停、暂停、正有一拍在跑、正在回话、引擎维护中）。
  manualWakeRefusal() {
    if (this.maintenance) return 'maintenance';
    const schedule = this.state(value => value.schedule);
    const now = this.clock();
    // 活动源照实算，和 tick 里手动醒来、进门后边界同一个判断。
    const checked = C.claimSlot({ ...schedule, epochMs: now, intervalMs: 1, lastSlotIndex: -1 }, now,
      { ...this.queueState(), off: this.off(), lastOwnerActivityAt: null, activityAvailable: this.syncActivity() });
    return checked.admitted ? null : checked.reason;
  }
  async tick({ manualId = null } = {}) {
    if (this.maintenance) return { due: false, reason: 'maintenance' };
    const activityAvailable = this.syncActivity();
    if (this.ticking) return { due: false, reason: 'tick_running' };
    this.ticking = true;
    let burst = null, alarm = null;
    try {
      if (this.recoverClock()) return { due: false, reason: 'clock_recovered' };
      const state = this.state(value => ({ schedule: value.schedule, lastOwnerActivityAt: value.lastOwnerActivityAt }));
      const now = this.clock();
      const guard = { ...this.queueState(), off: this.off(),
        lastOwnerActivityAt: state.lastOwnerActivityAt, activityAvailable };
      // 驱动力满溢：定时时段之前先问一句要不要醒连发的下一拍；进得了门才问（避免记一堆进不去的时段）。
      // 闹钟和持续跟进排在连发后面问（同一时刻只醒一拍）。
      if (manualId === null && (this.burst || this.alarm)) {
        // 活动源不可用时进门后第一道边界一定停下，这里用同一个判断，
        // 不放进门（闹钟不算响过、不消耗次数），等活动源恢复再响。
        const ready = !guard.off && !state.schedule.paused && !state.schedule.activeRunId
          && !guard.foregroundRunning && !guard.foregroundPending && !guard.foldBusy && guard.activityAvailable;
        burst = this.burst ? this.burst.next({ ready }) : null;
        if (!burst && this.alarm) alarm = this.alarm.next({ ready });
        if (burst || alarm) manualId = (burst || alarm).runId;
      }
      let slot = manualId === null ? C.claimSlot(state.schedule, now, guard) : (() => {
        if (typeof manualId !== 'string' || !(manualId.startsWith('heartbeat:manual:') || (burst && manualId === burst.runId)
            || (alarm && manualId === alarm.runId))) {
          throw new Error('heartbeat_manual_id_invalid');
        }
        // 手动唤醒复用常规准入规则，保持基准时刻和周期时隙。
        // 只有获准的用户私聊或终端能手动唤醒，因此用户刚活动不构成拒绝理由。
        // 仍检查暂停、停用、活动源、已有回合、前台和折叠状态，防止放行后立即中止。
        const checked = C.claimSlot({ ...state.schedule, epochMs: now, intervalMs: 1, lastSlotIndex: -1 }, now,
          { ...guard, lastOwnerActivityAt: null });
        return { ...checked, slotId: manualId, schedule: { ...state.schedule,
          activeRunId: checked.admitted ? manualId : state.schedule.activeRunId } };
      })();
      if (!slot.due) return slot;
      // 持续跟进追着的时候，整点那一拍让给追的那拍（追的那拍本身就是完整的一拍），免得前后脚给人类两封。
      if (manualId === null && slot.admitted && this.alarm?.pursuit?.()) {
        slot = { ...slot, admitted: false, reason: 'pursuit_active', schedule: { ...slot.schedule, activeRunId: state.schedule.activeRunId } };
      }
      this.store.append('heartbeat_slot', { schedule: slot.schedule, slotId: slot.slotId,
        admitted: slot.admitted, reason: slot.reason,
        // A bounded range accounts for elapsed slots without inventing model
        // experiences or allocating one row per millisecond after downtime.
        unobservedSlots: manualId === null && slot.skippedSlots > 0 ? {
          reason: 'not_observed', count: slot.skippedSlots, revision: state.schedule.revision,
          epochMs: state.schedule.epochMs, intervalMs: state.schedule.intervalMs,
          firstIndex: state.schedule.lastSlotIndex + 1, lastIndex: slot.schedule.lastSlotIndex - 1,
        } : null }, { id: `${slot.slotId}:slot`, at: now });
      if (!slot.admitted) return slot;
      const runtime = { runId: slot.slotId, startedAt: null, startedMonotonic: null, yieldRequestedAt: null, readAbort: new AbortController() };
      this.runtime = runtime;
      let status = 'completed'; let reason = null;
      const boundary = () => {
        if (runtime.maintenanceRequested) return 'maintenance';
        const activityAvailable = this.syncActivity();
        this.recoverClock();
        const stop = C.stepBoundary(runtime, this.clock(), { off: this.off(), activityAvailable,
          paused: this.state(value => value.schedule.paused), elapsedMs: this.budgetSnapshot(runtime.runId)?.elapsedMs ?? 0 });
        return stop ?? (runtime.clockRecovered ? 'clock_recovered' : null);
      };
      const stopBudgetReads = () => {
        if (this.runtime !== runtime) return;
        const remaining = this.budgetSnapshot(runtime.runId).remainingMs;
        if (remaining > 0) {
          runtime.budgetTimer = setTimeout(stopBudgetReads, remaining);
          runtime.budgetTimer.unref?.();
          return;
        }
        // Only model/read adapters receive this signal; writes keep their queue
        // until they finish. Recheck monotonic time rather than the wall clock.
        const error = new Error('heartbeat stopped: budget_exhausted');
        error.code = 'HEARTBEAT_YIELD'; error.stopReason = 'budget_exhausted';
        runtime.readAbort.abort(error);
      };
      try {
        const result = await this.runExclusive(async backend => {
          runtime.startedAt = this.clock(); runtime.startedMonotonic = this.monotonicClock();
          this.store.append('heartbeat_execution_start', { runId: runtime.runId, budgetMs: C.DEFAULTS.autonomousBudgetMs },
            { id: `${runtime.runId}:execution-start`, at: runtime.startedAt });
          const persisted = this.state(state => state.activeRun);
          runtime.yieldRequestedAt = persisted?.yieldRequestedAt ?? runtime.yieldRequestedAt;
          const stop = boundary();
          if (stop) return { stopReason: stop };
          stopBudgetReads();
          // Built at actual model start, not at the earlier scheduler tick.
          const latest = this.state(state => ({ mind: state.mind,
            lastOwnerMessageAt: state.lastOwnerMessageAt, lastOwnerMessageSource: state.lastOwnerMessageSource,
            lastOwnerActivityAt: state.lastOwnerActivityAt, lastOwnerActivitySource: state.lastOwnerActivitySource,
            lastOwnerActivitySeq: state.lastOwnerActivitySeq }));
          return this.execute({ backend, runId: runtime.runId, boundary,
            readSignal: runtime.readAbort.signal, yieldDeadline: () => C.yieldDeadline(runtime),
            dynamicTail: this.policy.dynamicTail({ now: this.clock(),
              lastOwnerMessageAt: latest.lastOwnerMessageAt, lastOwnerMessageSource: latest.lastOwnerMessageSource,
              lastOwnerActivityAt: latest.lastOwnerActivityAt, lastOwnerActivitySource: latest.lastOwnerActivitySource,
              lastOwnerActivitySeq: latest.lastOwnerActivitySeq }),
            mind: C.advanceMind(latest.mind, this.clock()),
            ...(burst ? { burst } : {}),
            ...(alarm ? { alarm } : {}),
          });
        });
        reason = result?.stopReason ?? boundary();
        if (result?.actionStatus === 'no_action') status = 'no_action';
        if (reason) status = 'stopped';
      } catch (error) {
        if (error?.code === 'HEARTBEAT_YIELD') {
          status = 'stopped'; reason = boundary() || error.stopReason || 'owner_returned';
        } else {
          status = runtime.maintenanceRequested || runtime.clockRecovered || runtime.yieldRequestedAt != null ? 'stopped' : 'failed';
          reason = runtime.maintenanceRequested ? 'maintenance' : runtime.yieldRequestedAt != null ? 'owner_returned'
            : runtime.clockRecovered ? 'clock_recovered' : 'execution_failed';
        }
      } finally {
        if (runtime.budgetTimer) clearTimeout(runtime.budgetTimer);
        // Do not release the queue while the adapter's actual operation remains alive.
        this.store.append('heartbeat_end', { runId: runtime.runId, status, reason, budget: this.budgetSnapshot(runtime.runId) },
          { id: `${runtime.runId}:end`, at: this.clock() });
        this.runtime = null;
        if (this.burstYieldTimer?.runId === runtime.runId) {
          clearTimeout(this.burstYieldTimer.handle);
          this.burstYieldTimer = null;
        }
      }
      return { ...slot, status, reason };
    } finally { this.ticking = false; }
  }
  start({ tickMs = 1000, onError = () => {} } = {}) {
    this.startOptions = { tickMs, onError };
    if (this.timer || this.maintenance) return;
    C.interval(tickMs);
    this.consumeOfflineSlots();
    this.timer = setInterval(() => { this.tick().catch(onError); }, tickMs);
    this.timer.unref();
  }
  async beginMaintenance() {
    this.maintenance = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // 一拍最长 900 秒，停机只给 120 秒，原来干等这一拍跑完、到点被 SIGKILL，
    // 正在写的信跟着没了。现在像给人类让路一样把这一拍停下：已经写好的信和合约里的正文照常提交（不扣），
    // 重启以后照常发出；没写完的念头和数值这一拍不记。
    if (this.runtime && !this.runtime.maintenanceRequested) {
      this.runtime.maintenanceRequested = true;
      const error = new Error('heartbeat stopped: maintenance');
      error.code = 'HEARTBEAT_YIELD'; error.stopReason = 'maintenance';
      this.runtime.readAbort.abort(error);
    }
    await require('../../core/session/maintenance-drain').waitUntil(() => !this.ticking);
    this.checkpoint();
    persistMindTail(this.store);
  }
  // 只重启桥、引擎没退出时由引擎调用，心跳定时器接着走。
  endMaintenance() {
    if (!this.maintenance) return false;
    this.maintenance = false;
    if (this.startOptions) this.start(this.startOptions);
    return true;
  }
  checkpoint() {
    if (this.store.available === false || this.store.readOnly) return false;
    try {
      const state = this.state();
      return writeSnapshot(this.store.directory, { key: 'controller', version: controllerSnapshotVersion,
        boundary: { seq: this.store.lastSeq, hash: this.store.records.at(-1)?.hash ?? null },
        state: { state, activeRunIndex: state.activeRun === null ? -1 : state.runs.indexOf(state.activeRun),
          mindReplayPrefix: snapshotMindPrefix(this.store) } });
    } catch (_) { return false; }
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; this.checkpoint(); persistMindTail(this.store); }
}

module.exports = { HeartbeatController, controllerState, findControllerRun };

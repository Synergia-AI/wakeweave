// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../contracts/diagnostic-error.cjs');

const { setTimeout: delay } = require('node:timers/promises');
const { RETAINED_EVENTS, EMPTY_BOUNDARY, validEventId, validLedgerId, identity, witness,
  cleanTemps } =
  require('./agent-delivery-checkpoint-file.cjs');
const { createCheckpointWriter } = require('./agent-delivery-checkpoint-writer.cjs');
const { createOutboxCleanup } = require('./agent-delivery-checkpoint-cleanup.cjs');
const { retainReceipts, checkAnchor, restoreReceipt, upgradeReceipts, createRecoveryEvidence } = require('./agent-delivery-checkpoint-recovery.cjs');
const { createCheckpointSources } = require('./agent-delivery-checkpoint-sources.cjs');
const { acceptVoid, remainingMissing } = require('./agent-delivery-checkpoint-void.cjs');
const { unresolvedFailure, retryPolicy, recordFailure, retryDue, retryDeadline, INVALID_FAILURE_SINCE, pendingSchedule, describePending, listManualRows, findManualRow } =
  require('./agent-delivery-checkpoint-retry.cjs');

const REPLAY_INTERVAL_MS = 5000;
const UNKNOWN_INTERVAL_MS = 30_000;
const SEND_TIMEOUT_MS = 120_000;

function createDeliveryCheckpoint({ file, eventLog, onNotify, log, uniqueWriter = false,
  now = Date.now, replayIntervalMs = REPLAY_INTERVAL_MS, unknownIntervalMs = UNKNOWN_INTERVAL_MS,
  outboxIntervalMs = 5000, write }) {
  let boundary = EMPTY_BOUNDARY;
  let ledgerId = null;
  let through = 0, retainedFrom = 0;
  let generation = 0;
  let receipts = new Map();
  const ahead = [];
  let evidence = createRecoveryEvidence(log);
  const pending = new Map();
  const observed = new Map();
  const retiredManual = new Set();
  let starting, loaded, loadTask, closed, timer, busy, closing, stopping;
  let activeReplay, acceptedVoid, replayDeadline, inFlight, unidentified, degraded;
  const sources = createCheckpointSources({ eventLog, uniqueWriter, log, outboxIntervalMs,
    boundaryId: () => boundary.eventId });
  const { damagedKeys, readWithRetry, readLedger } = sources;
  let replayAt = 0, throttledUntil = 0;
  let recovering = false, seedInventoryDigest;

  function markRecoveryQueue() { recovering = true; for (const row of pending.values()) if (row.state === 'pending') row.replay = true; }
  function acceptOutbox(row, ledger) { if (row.ledgerId === ledgerId) evidence.checkOutbox(row, ledger, markObserved); enqueue(row, true); }

  async function snapshot() {
    const ticket = generation;
    const ledger = !starting && !degraded && receipts.size > RETAINED_EVENTS
      ? await readWithRetry(sources.retentionView).catch(error => {
      log(`[engine-checkpoint] 事件账读取失败，暂缓淘汰回执：${diagnosticError(error)}`);
      return null;
    }) : null;
    if (ledger && ticket === generation && !starting) receipts = retainReceipts({ ledger, ledgerId, receipts, boundary, pending, activeReplay });
    const ordered = [...receipts.values()].sort((a, b) => a.eventId - b.eventId);
    return { version: 2, ...boundary, ledgerId, replayAt, throttledUntil,
      receipts: ordered.slice(0, RETAINED_EVENTS),
      ...(ordered.length > RETAINED_EVENTS ? { protectedReceipts: ordered.slice(RETAINED_EVENTS) } : {}),
      ...(damagedKeys.size ? { damagedOriginals: [...damagedKeys.values()] } : {}),
      ...(seedInventoryDigest ? { seedInventoryDigest } : {}),
      pending: [...pending.values()].map(row => ({ ...row })) };
  }

  const cleanup = createOutboxCleanup({ eventLog, log, readLedger, trackRemoval: sources.trackRemoval,
    getReceipt: key => receipts.get(key) ?? pending.get(key), saveProof: () => {
      if (closed) return false;
      writer.dirty();
      return writer.commit();
    },
    onRemoved(row, key) {
      if (row.state === 'resolved') retiredManual.add(key);
      if (pending.get(key)?.state === 'confirmed') {
        pending.delete(key);
        if (!closed) writer.dirty();
      }
    } });
  const writer = createCheckpointWriter(file, { snapshot, log, write, committed(state) {
    cleanup.add(state.pending.filter(row => row.state === 'confirmed'
      || (row.state === 'resolved' && !retiredManual.has(identity(row)))));
  } });

  async function load() {
    const { stored, damaged, unavailable } = await sources.loadCheckpoint(file);
    if (unavailable) return loaded = { unavailable };
    if (stopping) return;
    if (uniqueWriter) await cleanTemps(file);
    if (stored) {
      boundary = { eventId: stored.eventId, witness: stored.witness };
      if (stored.voidedFrom !== undefined) boundary.voidedFrom = stored.voidedFrom;
      ledgerId = stored.ledgerId ?? null;
      replayAt = Number(stored.replayAt) || 0;
      throttledUntil = Number(stored.throttledUntil) || 0;
      seedInventoryDigest = stored.seedInventoryDigest;
      if (seedInventoryDigest) log(`[engine-checkpoint] 首次种子盘面摘要=${seedInventoryDigest}`);
      for (const row of [...stored.receipts, ...(stored.protectedReceipts ?? [])]) {
        receipts.set(identity(row), restoreReceipt(row, stored.version));
      }
      for (const row of stored.damagedOriginals ?? []) damagedKeys.set(identity(row), row);
      for (const row of stored.pending ?? []) {
        if (row.sendActive) {
          delete row.sendActive;
          writer.dirty();
        }
        const unresolved = unresolvedFailure(row);
        if (row.state === 'sending') {
          delete row.sendDeadlineAt;
          recordFailure(row, { permanent: false, unknown: true, reason: '派发中断，结果未知', wait: 0 },
            now(), unknownIntervalMs);
          writer.dirty();
        } else if (['pending', 'manual'].includes(row.state) && unresolved) {
          markManual(row, unresolved.reason || '派发结果未知');
        } else if (row.state === 'manual' && !row.manualReason) {
          // 旧版仅按次数转人工，盘面没有永久失败的证据。沿用原定时间再判别一次。
          row.state = 'pending';
          writer.dirty();
        }
        pending.set(identity(row), row);
      }
      if ([...pending.values()].some(row => row.state === 'confirmed' || row.state === 'resolved')) writer.dirty();
      if ([...pending.values()].some(row => row.state === 'pending' && (row.attempts || row.replay))) markRecoveryQueue();
    }
    loaded = { legacy: stored?.version === 1, fresh: !stored, damaged };
  }

  function checkBoundary(ledger, outbox, currentId, previousId) {
    retainedFrom = ledger.first;
    if (!checkAnchor({ ledger, outbox, currentId, previousId, boundary, receipts, pending, unidentified, through, log })) { boundary = EMPTY_BOUNDARY; writer.dirty(); }
  }
  function reconcileEvidence(ledger, outbox, anchor) { evidence.reconcile({ ledger, ledgerId, receipts, pending, damagedKeys, outbox, anchor, markObserved, settle }); }

  function requestReplay(replay, sendReplay, dropConnection) {
    if (replay && sendReplay) {
      sendReplay(replay);
      if (dropConnection && replay.through !== null) {
        replayDeadline = setTimeout(() => {
          log(`[engine-checkpoint] 回放等待超时 from=${replay.from} through=${replay.through}；断开后重新核对`);
          dropConnection();
        }, 30_000);
        replayDeadline.unref();
      }
    }
  }

  function start(status, sendReplay, dropConnection) {
    // 重连后从当前账重新取得超前记录，旧连接的异步结果不能确认新引擎可能复用的编号。
    const ticket = ++generation;
    sources.stop();
    clearTimeout(replayDeadline);
    const frames = [];
    starting = frames;
    return (async () => {
      loadTask ??= load().catch(error => { loadTask = undefined; throw error; });
      await loadTask;
      const [ledger, outbox] = await sources.initial(loaded.damaged);
      if (ticket !== generation || stopping) return;
      if (sources.holdDelivery(file, loaded, ledger, outbox, ledgerId, status.eventLedgerId)) {
        log('[engine-checkpoint] 通知历史身份缺失，暂停投递待人工核对，恢复原件后重连');
        unidentified = true;
        starting = null;
        if (loaded.fresh || loaded.unavailable) loadTask = undefined;
        return null;
      }
      ahead.length = 0;
      observed.clear();
      degraded = !ledger;
      const advertised = status.eventReplayFrom;
      through = Number.isSafeInteger(advertised) && advertised >= 0 ? advertised : null;
      const currentId = validLedgerId(status.eventLedgerId) ? status.eventLedgerId : null;
      unidentified = status.notificationStatus === 'unavailable' && currentId === null;
      if (status.notificationStatus === 'unavailable') {
        log(`[engine-checkpoint] 引擎通知状态不可用 ledger=${currentId ?? '?'}：${status.eventSequenceIssue ? '发号待核对' : '交接待核对'}`);
      }
      // 恢复时仍按握手前的账代核对。旧版检查点没有账代，不能当成已经换账。
      if (loaded.damaged) {
        if (unidentified) throw new Error('原检查点损坏，等待核对账代');
        require('./agent-delivery-checkpoint-recovery.cjs').preserveDamaged(pending, ledger, outbox, currentId);
      }
      const previousId = ledgerId;
      evidence = createRecoveryEvidence(log);
      upgradeReceipts(receipts, ledger, currentId, writer.dirty);
      if (ledger) checkBoundary(ledger, outbox, currentId, previousId);
      else if (!unidentified && previousId !== null && previousId !== currentId) {
        // 已明确换代，旧账的连续末号不能写到新账上。
        boundary = EMPTY_BOUNDARY;
      }
      if ((!unidentified && ledgerId !== currentId) || loaded.fresh || loaded.legacy) writer.dirty();
      if (!unidentified) ledgerId = currentId;

      acceptedVoid = acceptVoid({ status, ledger, outbox: [...outbox, ...damagedKeys.values()], receipts, pending, boundary, frames, log });
      if (acceptedVoid) settle(acceptedVoid, acceptedVoid.voidedFrom);

      const empty = loaded.fresh && ledger?.last === 0 && (through === 0 || through === null);
      if (ledger && loaded.fresh && !empty) log('[engine-checkpoint] 缺少首次换版种子；请求现存事件');
      loaded = { legacy: false, fresh: false };
      const replay = degraded || empty || unidentified ? null
        : { from: boundary.eventId, through: status.eventReplayVersion === 1 ? through : null };
      activeReplay = sendReplay ? replay : null;
      if (empty) {
        // 空账也立即落盘。后续首次通知即使遇上强杀，仍有从 0 补发的锚点。
        await writer.commit();
        if (ticket !== generation || stopping) return;
      }
      starting = null;
      if (ledger && !unidentified) reconcileEvidence(ledger, outbox);
      for (const row of outbox) acceptOutbox(row, ledger);
      requestReplay(replay, sendReplay, dropConnection);
      for (const frame of frames) ingest(...frame);
      schedule();
      sources.watch({ active: () => !stopping && ticket === generation,
        hasPending: row => pending.has(identity(row)), accept: acceptOutbox, schedule,
        resume: degraded ? (restored, rows) => {
          log('[engine-checkpoint] 观察账恢复可读，重新核对检查点');
          // 双重故障时握手可能没有末号。以恢复截面补齐回放上界，让后续实时通知退出补发节流。
          if (status.eventReplayVersion === 1) through = Math.max(through ?? 0, restored.last);
          upgradeReceipts(receipts, restored, currentId, writer.dirty);
          checkBoundary(restored, rows, currentId, previousId);
          degraded = false;
          if (unidentified) return;
          const range = { from: boundary.eventId, through: status.eventReplayVersion === 1 ? through : null };
          activeReplay = sendReplay ? range : null;
          reconcileEvidence(restored, rows, advertised ?? restored.last);
          requestReplay(range, sendReplay, dropConnection);
          if (receipts.size > RETAINED_EVENTS) writer.dirty();
        } : null });
      return replay;
    })().catch(error => {
      if (ticket === generation && !closed) {
        log(`[engine-checkpoint] 无法核对事件账或检查点：${diagnosticError(error)}；重连后再读`);
      }
      throw error;
    });
  }

  function markObserved(row) {
    const key = identity(row);
    if (ledgerId && observed.has(row.eventId) && observed.get(row.eventId) !== key) evidence.conflict(row.eventId);
    if (!receipts.has(key) && pending.get(key)?.state !== 'resolved') evidence.verifyNotification(row, ahead);
    observed.set(row.eventId, key);
  }

  function settle(row, voidedFrom) {
    // 观察帧只需保留区间与末行见证。无法证明的洞留给回放和人工对账。
    if (row.eventId <= boundary.eventId || evidence.blocked(row.eventId)) return;
    if (degraded) return evidence.defer(row);
    let start = voidedFrom ?? row.eventId;
    let end = { eventId: row.eventId, witness: row.witness };
    if (voidedFrom) end.voidedFrom = voidedFrom;
    let index = ahead.findIndex(range => range.end.eventId + 1 >= start);
    if (index === -1) index = ahead.length;
    while (index < ahead.length && ahead[index].start <= end.eventId + 1) {
      const range = ahead[index];
      start = Math.min(start, range.start);
      if (range.end.eventId > end.eventId) end = range.end;
      ahead.splice(index, 1);
    }
    ahead.splice(index, 0, { start, end });
    advanceBoundary();
    if (ahead.length > RETAINED_EVENTS) {
      const range = ahead.pop();
      log(`[engine-checkpoint] 超上限 missing=${JSON.stringify([[range.start, range.end.eventId]])}`);
    }
  }

  function advanceBoundary() { if (!degraded && ahead[0]?.start === boundary.eventId + 1) { boundary = ahead.shift().end; writer.dirty(); } }
  function settleObserved(row, key) { if (row.ledgerId === ledgerId && observed.get(row.eventId) === key) { observed.delete(row.eventId); settle(row); } }

  function enqueue(row, replay) {
    const key = identity(row);
    if (damagedKeys.delete(key) && !pending.has(key)) {
      markManual(row, '原检查点损坏，交接原件恢复可读后待核对');
      row.possibleDuplicate = true;
    }
    const receipt = receipts.get(key);
    const legacy = receipts.get(identity({ ...row, ledgerId: null }));
    if (!receipt && row.ledgerId && legacy?.legacyLedgerId === row.ledgerId) {
      log(`[engine-checkpoint] 旧回执等待原文核对 event=${row.eventId}，暂缓重发`);
      return;
    }
    if (receipt) {
      if (row.outboxProof) receipt.outboxProof = true;
      settleObserved(row, key);
      if (row.state === 'pending' && row.fromOutbox && !pending.has(key)) {
        pending.set(key, { ...row, state: 'confirmed' });
        writer.dirty();
      }
      return;
    }
    const previous = pending.get(key);
    if (previous) {
      if (row.outboxProof) previous.outboxProof = true;
      if (previous.state === 'resolved' || previous.state === 'confirmed') settleObserved(row, key);
      return;
    }
    pending.set(key, { ...row, replay: replay || recovering });
    writer.dirty();
  }

  function ingest(msg, line, notification) {
    if (stopping) return;
    if (starting) { starting.push([msg, line, notification]); return; }
    if (unidentified) return;
    const id = msg.eventId;
    if (!validEventId(id) || (notification && typeof msg.text !== 'string')) {
      if (notification) log('[engine-checkpoint] 格式无效的通知需人工查证');
      return;
    }
    const row = { ledgerId, eventId: id, witness: witness(line) };
    evidence.checkFrame(row);
    if (!notification && ledgerId && observed.has(id) && observed.get(id) !== identity(row)) evidence.conflict(id);
    if (!notification) { settle(row); return; }
    markObserved(row);
    enqueue({ ...row, raw: line, state: 'pending', attempts: 0, nextAt: 0 }, through === null || id <= through);
    schedule();
  }

  function markManual(row, reason) {
    row.state = 'manual';
    row.manualReason = reason;
    logFailure(row, Boolean(row.failures?.at(-1)?.unknown));
    writer.dirty();
  }

  function schedule(minimum = 0) {
    clearTimeout(timer);
    if (stopping || starting || unidentified) return;
    const at = now();
    const { next, deadline } = pendingSchedule(pending.values(), at, markManual);
    if (!next && !busy) recovering = false;
    const due = next && !busy ? retryDue(next, { replayAt, throttledUntil }) : Infinity;
    const when = Math.min(Math.max(at + minimum, due), deadline);
    if (!Number.isFinite(when)) return;
    timer = setTimeout(() => {
      const current = now();
      if (when === deadline || deadline <= current || due > current) schedule();
      else inFlight = deliver(next).finally(() => { inFlight = undefined; });
    }, Math.min(2 ** 31 - 1, Math.max(0, when - at)));
    timer.unref();
  }

  async function deliver(row) {
    if (stopping || starting || unidentified || busy || row.state !== 'pending') return;
    busy = true;
    const isReplay = row.replay || row.attempts > 0;
    const resumeAt = replayAt;
    row.state = 'sending';
    row.attempts++;
    row.sendDeadlineAt = now() + SEND_TIMEOUT_MS;
    if (isReplay) replayAt = now() + replayIntervalMs;
    writer.dirty();
    schedule();
    const committed = await writer.commit();
    const at = now();
    const deadline = retryDeadline(row, at);
    if (!committed || stopping || deadline === null || deadline <= at) {
      row.state = 'pending';
      row.attempts--;
      delete row.sendDeadlineAt;
      replayAt = resumeAt;
      if (committed && !stopping) {
        markManual(row, deadline === null ? INVALID_FAILURE_SINCE : '派发前持续失败已满 24 小时');
      } else writer.dirty();
      busy = false;
      schedule(committed ? 0 : 500);
      return;
    }
    if (isReplay) {
      replayAt = at + replayIntervalMs;
      writer.dirty();
    }
    const id = row.eventId;
    const key = identity(row);
    if (isReplay) log(`[engine-checkpoint] event=${id} 补发／可能重复`);
    const controller = new AbortController();
    const send = Promise.resolve().then(() => onNotify(JSON.parse(row.raw).text, controller.signal));
    try {
      const timeout = delay(SEND_TIMEOUT_MS, null, { ref: false, signal: controller.signal }).then(() => {
        row.sendActive = true;
        controller.abort();
        throw Object.assign(new Error('通知发送超时'), { deliveryOutcome: 'unknown' });
      });
      if (await Promise.race([send, timeout]) === false) throw new Error('通知未发出');
      if (closed) return;
      delete row.sendDeadlineAt;
      log(`[daemon-notify] event=${id} delivery=confirmed`);
      receipts.set(key, restoreReceipt(row, 2));
      row.state = 'confirmed';
      settleObserved(row, key);
      writer.dirty();
    } catch (error) {
      if (closed) return;
      delete row.sendDeadlineAt;
      const policy = retryPolicy(error);
      recordFailure(row, policy, now(), unknownIntervalMs);
      if (policy.throttle) throttledUntil = Math.max(throttledUntil, row.nextAt);
      if (row.state === 'pending' && !recovering) markRecoveryQueue();
      writer.dirty();
      await writer.commit();
      logFailure(row, policy.unknown);
    } finally {
      controller.abort();
      if (row.sendActive && !closed) {
        // 结论已经转人工。真实请求退出前不放行切换，也不把迟到成功当作新回执。
        await send.catch(() => {});
        if (closed) return;
        delete row.sendActive;
        writer.dirty();
      }
    }
    busy = false;
    schedule();
  }

  function logFailure(row, unknown) {
    const { status, reason, nextAt, elapsedMs } = describePending(row, { replayAt, throttledUntil }, now());
    const marker = row.state === 'manual' ? '待人工处理' : '保留补发进度';
    log(`[engine-checkpoint] event=${row.eventId} delivery=${unknown ? 'unknown' : 'failed-or-unconfirmed'}；${marker}；${status} reason=${reason} nextAt=${nextAt} elapsed_ms=${elapsedMs}`);
  }

  function finishReplay({ from, through: end, missing }) {
    // 疏回执只用于同一条通知去重。缺失的观察事件或通知都不能推动连续末号。
    missing = remainingMissing(missing, acceptedVoid);
    if (missing.length) log(`[engine-replay] from=${from} through=${end} missing=${JSON.stringify(missing)}`);
    const trimmed = missing.filter(range => Array.isArray(range) && range.length === 2
      && range.every(validEventId) && range[0] < retainedFrom)
      .map(([first, last]) => [first, Math.min(last, retainedFrom - 1)]);
    if (trimmed.length) log(`[engine-checkpoint] 保留窗之前的缺号=${JSON.stringify(trimmed)}`);
    const unconfirmed = [...pending.values()].filter(row => row.ledgerId === ledgerId
      && row.eventId <= end && row.state !== 'confirmed' && row.state !== 'resolved').length;
    if (unconfirmed) log(`[engine-checkpoint] 确实未确认通知=${unconfirmed}`);
    abandonReplay();
  }

  function abandonReplay() { clearTimeout(replayDeadline); if (!activeReplay) return; activeReplay = null; if (receipts.size > RETAINED_EVENTS) writer.dirty(); }
  function disconnect() { generation++; if (acceptedVoid) { ahead.length = 0; acceptedVoid = undefined; } sources.stop(); abandonReplay(); }
  function stopIntake() { stopping = true; clearTimeout(timer); sources.stop(); clearTimeout(replayDeadline); }

  function close() {
    stopIntake();
    closing ??= (async () => {
      const end = Date.now() + 2000;
      const controller = new AbortController();
      try {
        if (inFlight) await Promise.race([inFlight, delay(1750, { signal: controller.signal })]);
      } finally { controller.abort(); }
      closed = true;
      const ok = await writer.close(end);
      if (!ok) log('[engine-checkpoint] 停机前未能提交；待投档保留供下次恢复');
      await cleanup.close(end);
      return ok;
    })();
    return closing;
  }

  function listManual() {
    return listManualRows(pending, { replayAt, throttledUntil }, now());
  }

  async function resolveManual(eventId, { reason = 'operator-resolved', ledgerId: targetLedger = null } = {}) {
    if (closed) throw new Error('检查点已关闭');
    const row = findManualRow(pending, eventId, targetLedger);
    if (!row) return { resolved: false, eventId: Number(eventId), boundary: { ...boundary } };
    const key = identity(row);
    row.state = 'resolved';
    row.resolvedAt = now();
    row.resolvedReason = String(reason || 'operator-resolved').slice(0, 200);
    receipts.set(key, restoreReceipt(row, 2));
    if (row.ledgerId === ledgerId) {
      observed.delete(row.eventId);
      settle(row);
    }
    writer.dirty();
    const committed = await writer.commit();
    log(`[engine-checkpoint] event=${row.eventId} 已人工核销（${row.resolvedReason}），boundary=${boundary.eventId}`);
    return { resolved: true, committed, eventId: row.eventId, boundary: { ...boundary } };
  }

  return { start, observe: (msg, line) => ingest(msg, line, false), notify: (msg, line) => ingest(msg, line, true),
    finishReplay, disconnect, stopIntake, close, listManual, resolveManual };
}

module.exports = { createDeliveryCheckpoint, REPLAY_INTERVAL_MS, UNKNOWN_INTERVAL_MS };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { CHECKPOINT_FILE, readLedgerId, readCheckpoint, hasObservationHistory } =
  require('../../core/session/agent-delivery-checkpoint-file.cjs');
const { syncFolder } = require('./agent-engine-notification-temps.js');
const { reservation, readHighWater, unusedTail, markFailed } = require('./agent-engine-reservation.js');

function renameHighWater(file, bytes) {
  const temp = file + '.tmp-' + randomUUID();
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch (failure) { if (failure.code !== 'ENOENT') throw failure; }
    throw error;
  }
}

// 首次升级或回滚后再升级，旧版检查点可能比高水位文件和裁剪后的日志都靠前。
function checkpointFloor(eventLog, checkpoint, floor, unreadable, stored) {
  const state = readCheckpoint(checkpoint);
  // 上一任的段尾只能约束那一任。回滚后旧引擎还可能越过它，回执和交接也都只是下限。
  if (unreadable === 'ENOENT') {
    // 允许从未创建观察文件的新部署或仅有交接记录的部署初始化。
    if (hasObservationHistory(state)) {
      throw new Error('旧检查点仍在，观察账缺席');
    }
  } else if (unreadable) {
    if (unreadable !== 'EISDIR' || stored || floor || state || readLedgerId(eventLog)) {
      const detail = typeof unreadable === 'string' ? '：' + unreadable : '，需要人工核对观察账';
      throw new Error('旧账未读全，无法核对末号' + detail);
    }
    // 全新部署的空目录没有旧账代，仍可建立第一段。
    return 0;
  }
  if (!state) return floor;
  // v1 没有账代，宁可多留缺口也不复用已见编号。此处只取下限，不赋予投递确认。
  if (state.version === 1) return Math.max(floor, state.eventId, ...state.receipts.map(row => row.eventId));
  const ledgerId = readLedgerId(eventLog);
  if (ledgerId && state.ledgerId === ledgerId) {
    floor = Math.max(floor, state.eventId);
    for (const row of [...state.receipts, ...(state.protectedReceipts ?? []), ...state.pending]) {
      if (row.ledgerId === ledgerId || row.legacyLedgerId === ledgerId) floor = Math.max(floor, row.eventId);
    }
  }
  return floor;
}

// 与观察账共用一个序列。普通事件也占号，账代暂不可辨时仍须保护它们。
// 只在引擎取得独占权后核对。先耐久公布再使用，崩溃最多留下缺号。
function createEventSequence(eventLog, log) {
  const checkpoint = path.join(path.dirname(eventLog), CHECKPOINT_FILE);
  const file = checkpoint + '.high-water';
  // 本进程只向回放公布实际末号。重启后才把上次预留的余号一并跳过。
  let last = 0, reservedThrough, failure;
  let pendingWrite, current, eventVoid;
  let stopped = false;

  function persist(end, segment) {
    // 改名成功但目录同步失败时，重试同一上界，不把盘上的值写低。
    pendingWrite = end;
    renameHighWater(file, segment?.bytes ?? end + '\n');
    syncFolder(path.dirname(file));
    reservedThrough = end;
    current = segment;
    pendingWrite = undefined;
  }

  function fail(error) {
    const location = /^旧账未读全，无法核对末号：观察账残尾偏移=\d+，需要人工保全原件并核对高水位与交接目录$/u;
    const message = '事件高水位无法核对或写入，拒绝发号：' + (location.test(error.message) ? error.message : diagnosticError(error));
    if (failure?.message !== message) log('[events] ' + message);
    failure = new Error(message, { cause: error });
  }

  function reconcile(floor, unreadable, observation) {
    if (stopped) return;
    last = Math.max(last, floor);
    try {
      if (reservedThrough === undefined) {
        const stored = readHighWater(file);
        last = Math.max(last, stored?.through ?? 0);
        last = checkpointFloor(eventLog, checkpoint, last, unreadable, stored);
        reservedThrough = stored?.through ?? null;
        eventVoid = unusedTail(stored, observation, floor);
      }
      if (reservedThrough === null || last > reservedThrough || pendingWrite !== undefined) {
        persist(Math.max(last, pendingWrite ?? 0));
      }
      if (failure) log(`[events] 事件高水位恢复，末号=${last}`);
      failure = undefined;
    } catch (error) { fail(error); }
  }

  function allocate(beforeIssue) {
    if (stopped) throw new Error('引擎已停机，拒绝发号');
    if (failure) throw failure;
    try {
      if (reservedThrough === undefined) throw new Error('尚未核对事件高水位');
      if (!Number.isSafeInteger(last + 1)) throw new Error('已用尽安全整数编号');
      if (last === reservedThrough) {
        const segment = reservation(eventLog, last + 1);
        persist(segment.through, segment);
      }
      // 仅待编号通知在此同步改名。正式名公布前失败，下一次仍可用这个号。
      beforeIssue?.(last + 1);
      last++;
      return last;
    } catch (error) {
      fail(error);
      throw failure;
    }
  }

  function observationFailed(id) {
    // 通知可能在异步交接中跨段。旧段已被新预留覆盖，不能污染下一段。
    if (!current || id < current.first) return true;
    if (current.invalidated !== undefined) return current.invalidated;
    current.invalidated = markFailed(file, current.through, log);
    if (current.invalidated) return true;
    try {
      renameHighWater(file, current.through + '\n');
      syncFolder(path.dirname(file));
      current.invalidated = true;
    } catch (error) {
      log(`[events] 无法撤销段证明 through=${current.through}：${diagnosticError(error)}，停止广播未入账事件，需人工核对`);
    }
    return current.invalidated;
  }

  // 只退本进程预留的余号。启动时读入的旧段尾已计入 last，不能靠观察账推断旧缺口。
  function finish() {
    if (stopped) return;
    stopped = true;
    if (failure || !(reservedThrough > last)) return;
    try {
      if (readHighWater(file)?.through !== reservedThrough) throw new Error('预留段尾已变化');
      renameHighWater(file, last + '\n');
    } catch (error) {
      log(`[events] 停机未能缩回事件高水位：${diagnosticError(error)}`);
      return;
    }
    try {
      syncFolder(path.dirname(file));
    } catch (error) {
      // 改名已生效，目录同步失败时尽力恢复原段尾。两种盘面都覆盖所有已发编号。
      log(`[events] 停机缩回事件高水位后目录同步失败：${diagnosticError(error)}`);
      try { persist(reservedThrough, current?.invalidated === undefined ? current : undefined); }
      catch (restore) {
        log(`[events] 事件高水位原段尾恢复未确认：${diagnosticError(restore)}`);
      }
    }
  }

  return { reconcile, allocate, finish, observationFailed, eventVoid: () => eventVoid,
    last: () => last, failure: () => failure };
}

module.exports = { createEventSequence };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const fs = require('node:fs');
const path = require('node:path');
const { fileLines } = require('../../core/durable/file-lines.js');
const { witness, parseLedger } = require('../../core/session/agent-delivery-checkpoint-file.cjs');
const { createEngineNotifications } = require('./agent-engine-notifications.js');
const { createEventSequence } = require('./agent-engine-event-sequence.js');
const { syncFolder } = require('./agent-engine-notification-temps.js');
const { encodeFrame } = require('../../core/contracts/engine-jsonl.cjs');

// 独占写入时只回收这次未完成的字节。既有行和发号记录不动，通知原文仍由交接队列持有。
function appendWholeLine(fd, size, bytes) {
  let offset = 0;
  try {
    while (offset < bytes.length) {
      const count = fs.writeSync(fd, bytes, offset, bytes.length - offset);
      if (count <= 0) throw new Error('事件日志追加写入未前进');
      offset += count;
    }
  } catch (error) {
    try {
      if (fs.fstatSync(fd).size !== size + offset) throw new Error('观察账长度变化');
      if (offset) {
        fs.ftruncateSync(fd, size);
        fs.fsyncSync(fd);
      }
    } catch (failure) {
      throw new Error(`偏移=${size} 短写无法回收，需要人工核对：${failure.message}`, { cause: error });
    }
    throw error;
  }
}

function missingEventRanges(from, through, seen) {
  const missing = [];
  let next = from + 1;
  for (const id of [...seen].sort((a, b) => a - b)) {
    if (id > next) missing.push([next, id - 1]);
    next = id + 1;
  }
  if (next <= through) missing.push([next, through]);
  return missing;
}

function createEventStream({ eventLogPath, maxEventLogEntries, maxEventLogAgeMs, now, log, publishLine,
  onNotificationReady = () => {} }) {
  const notifications = createEngineNotifications(eventLogPath, log, onNotificationReady);
  const sequence = createEventSequence(eventLogPath, log);
  let uncheckedObservation, startupObservation;
  let observedLastEventId = 0;
  try {
    const last = loadLastEventId(true);
    if (last === null) uncheckedObservation = 'ENOENT';
    else observedLastEventId = last;
  } catch (error) { uncheckedObservation = error.code || true; }
  let sequenceReady = false;
  let recoverOnFirstUse = false;
  let sequenceWait, idleRecovery, flushHandle;
  const frames = [];
  let bufferedBytes = 0, skipped = 0;

  // 只缓存普通观察帧。通知独立保全，不能进入这个可丢弃的窗口。
  function bufferFrame(event) {
    const raw = JSON.stringify(event);
    const bytes = Buffer.byteLength(raw);
    if (frames.length >= 256 || bufferedBytes + bytes > 1024 * 1024) {
      if (++skipped === 1) log('[events] 观察帧缓冲已满，回放将有缺口，通知仍独立交接');
      return false;
    }
    if (!frames.length && !sequenceReady) notifications.watchScan(true);
    frames.push({ raw, bytes });
    bufferedBytes += bytes;
    return true;
  }

  function flushFrames() {
    flushHandle = undefined;
    if (!sequenceReady) return;
    for (const frame of frames.splice(0, 16)) {
      bufferedBytes -= frame.bytes;
      publishReady(JSON.parse(frame.raw));
    }
    if (frames.length) flushHandle = setImmediate(flushFrames);
    else if (skipped) {
      log(`[events] 观察帧恢复，回放缺口共 ${skipped} 帧`);
      skipped = 0;
    }
  }

  function closeFrames() {
    clearImmediate(flushHandle);
    if (frames.length) log(`[events] 停机时观察帧未排空，回放缺口共 ${frames.length + skipped} 帧`);
    frames.length = 0;
    bufferedBytes = 0;
  }
  const backlog = require('./agent-engine-notification-backlog').createNotificationBacklog({
    eventLog: eventLogPath, log,
    issue(commit) {
      lastEventId();
      if (!sequenceReady || sequence.failure()) throw sequence.failure() || new Error('等待高水位核对');
      const ledgerId = notifications.identify();
      sequence.allocate(id => commit(ledgerId, id));
    },
    broadcast({ eventId, raw }, retain) {
      if (appendEvent(eventId, raw, retain) !== null) publishLine(raw + '\n');
    },
  });

  // 观察账读取失败留在恢复扫描外。持久高水位和交接记录独立核对，
  // 避免扫描一直留着 scanIssue，notify() 永远等不到扫描结束。
  // 读取失败不在此逐条记日志：appendEvent 会在写入也失败时按状态切换记一次。
  function readObservation() {
    try {
      const last = loadLastEventId();
      // 先前读失败的文件可能正在换名，暂时缺席时保留下次取号前的复查。
      if (last === null) return 0;
      observedLastEventId = Math.max(observedLastEventId, last);
      uncheckedObservation = false;
      return last;
    } catch (error) {
      uncheckedObservation = error.code || true;
      return 0;
    }
  }

  function advanceSequence() {
    if (!notifications.sequenceChecked()) return;
    if (uncheckedObservation) readObservation();
    sequence.reconcile(Math.max(notifications.lastEventId(), observedLastEventId), uncheckedObservation, startupObservation);
    sequenceReady = true;
    if (frames.length && !flushHandle) {
      notifications.watchScan(waitingForLedger);
      flushHandle = setImmediate(flushFrames);
    }
    sequenceWait?.resolve();
    sequenceWait = undefined;
  }

  function lastEventId() {
    if (recoverOnFirstUse) {
      recoverOnFirstUse = false;
      notifications.recover(() => {
        advanceSequence();
        if (sequenceReady) onNotificationReady();
      }, uncheckedObservation ? readObservation : undefined, backlog.restore);
    }
    // 观察账曾不可读时，每次取编号前再试一次；恢复可读后先把已落盘号纳入，
    // 新号只能前进，不会和恢复出来的旧号重复或倒退。
    if (!sequenceReady || uncheckedObservation || sequence.failure()) advanceSequence();
    return sequence.last();
  }

  function waitForSequence() {
    sequenceWait ??= Promise.withResolvers();
    return sequenceWait.promise;
  }

  function loadLastEventId(startup = false) {
    try {
      const raw = fs.readFileSync(eventLogPath, 'utf8');
      if (raw && !raw.endsWith('\n')) {
        const offset = Buffer.byteLength(raw.slice(0, raw.lastIndexOf('\n') + 1));
        throw Object.assign(new Error('观察账尾行不完整'), {
          code: `观察账残尾偏移=${offset}，需要人工保全原件并核对高水位与交接目录`,
        });
      }
      const { last, boundary } = parseLedger(raw, Infinity, { strict: true });
      if (startup && last) startupObservation = boundary;
      return last;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
  }

  function pruneEventLog() {
    let lines;
    try {
      lines = fs.readFileSync(eventLogPath, 'utf8').split('\n').filter(Boolean);
    } catch (_) {
      return 0;
    }
    const cutoff = now() - maxEventLogAgeMs;
    const pinned = new Set();
    let check;
    function protectedNotice(event, raw) {
      if (notifications.holds(event.eventId)) return true;
      try {
        check ??= require('../../core/session/notification-originals.cjs').originalCheck(eventLogPath);
        return Boolean(check({ eventId: event.eventId, witness: witness(raw), raw }));
      } catch { return true; }
    }
    let highest = 0, highestLine;
    let kept = lines.filter((line) => {
      try {
        const event = JSON.parse(line);
        if (Number.isSafeInteger(event.eventId) && event.eventId > highest) {
          highest = event.eventId;
          highestLine = line;
        }
        if (event.type === 'notify' && protectedNotice(event, line)) pinned.add(line);
        return pinned.has(line) || event.at >= cutoff;
      } catch (_) {
        // 坏行可能是唯一残存的通知证据。
        pinned.add(line);
        return true;
      }
    });
    if (kept.length > maxEventLogEntries) {
      const first = kept.length - maxEventLogEntries;
      kept = kept.filter((line, index) => index >= first || pinned.has(line));
    }
    if (kept.length !== lines.length) {
      // 异步交接的低号通知可能最后入账。裁剪若会抹掉已广播的最高号，
      // 必须先撤销本段证明，否则重启会把它也算进未使用的尾段。
      if (highest && !kept.includes(highestLine) && !sequence.observationFailed(highest)) {
        throw new Error('裁剪无法保全事件最大号');
      }
      const tmp = `${eventLogPath}.tmp`;
      fs.writeFileSync(tmp, kept.length ? `${kept.join('\n')}\n` : '', { encoding: 'utf8', mode: 0o600,
        ...(pinned.size ? { flush: true } : {}) });
      fs.renameSync(tmp, eventLogPath);
      if (pinned.size) syncFolder(path.dirname(eventLogPath));
      fs.chmodSync(eventLogPath, 0o600);
    }
    return kept.length;
  }

  // 每次 append 都 prune 的代价：读全文件 + 逐行 JSON.parse + 超限就整文件重写。
  // 事件日志长期顶在条数上限（实测稳定 1000 行 ≈ 700KB），于是每个流式 chunk
  // 都要付一次全文件读写——一条 30 段的私聊回复就是 60 次，全部同步阻塞 daemon
  // 事件循环。改为在内存里记行数：没到上限时一次盘都不用读，到了才清理。
  // 条数上限的保证与原来完全一致（不是按次数节流，那会让文件短暂超限）。
  // null = 尚未建立基线，下一次 append 先跑一遍 prune 顺便清理上次遗留。
  let eventLineCount = null;
  let eventLogFailureLogged = false;

  // 事件日志只服务终端/窗口回放，不是对话的事实源。
  // 写盘失败（ENOSPC、属主被换成 root、EPERM）以前会从 readline 回调同步抛出
  // 或在 .catch 里二次抛出，整个 daemon 退出，之后每条消息再崩一次。现在降级为
  // 只广播不落盘，并只在状态切换时各记一次日志，避免刷屏。
  // true 已入账，false 已撤销证明可继续广播，null 连撤销也失败。
  function appendEvent(eventId, raw, retain = false, retry = false) {
    try {
      let repairMode;
      const fd = fs.openSync(eventLogPath, 'a+', 0o600);
      try {
        const { size, mode } = fs.fstatSync(fd);
        repairMode = (mode & 0o7777) !== 0o600;
        const tail = Buffer.alloc(1);
        if (size > 0 && (fs.readSync(fd, tail, 0, 1, size - 1) !== 1 || tail[0] !== 10)) {
          throw new Error('观察账尾行未核清，需要人工保全原件并核对高水位');
        }
        // 仅恢复分支核对整行。上次可能已写完，随后文件或目录同步失败。
        const present = retry && size > 0 && fs.readFileSync(fd, 'utf8').split('\n').slice(0, -1).includes(raw);
        if (!present) appendWholeLine(fd, size, Buffer.from(raw + '\n'));
        if (retain) fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      if (retain) syncFolder(path.dirname(eventLogPath));
      if (repairMode) fs.chmodSync(eventLogPath, 0o600);
      if (eventLineCount === null) eventLineCount = pruneEventLog();
      else if (++eventLineCount > maxEventLogEntries) eventLineCount = pruneEventLog();
      if (eventLogFailureLogged) {
        eventLogFailureLogged = false;
        log('[events] 事件日志恢复写入');
      }
      return true;
    } catch (error) {
      eventLineCount = null;
      if (!eventLogFailureLogged) {
        eventLogFailureLogged = true;
        log(`[events] 事件日志写入失败，降级为只广播不落盘；此期间通知不能补发（对话不受影响）：${diagnosticError(error)}`);
      }
    }
    return sequence.observationFailed(eventId) ? false : null;
  }

  function publish(event) {
    lastEventId();
    if (!sequenceReady || frames.length) return bufferFrame(event);
    return publishReady(event);
  }

  function publishReady(event) {
    // 观察帧不能取号时仍允许独立的问答响应返回。发号器已记录故障。
    const at = now();
    let eventId;
    try { eventId = sequence.allocate(); }
    catch (_) { return; }
    // 保留原有字段次序，编号只取本次预留值。
    const full = { type: 'event', at, eventId, ...event };
    full.eventId = eventId;
    const raw = JSON.stringify(full);
    if (appendEvent(eventId, raw) === null) return;
    publishLine(`${raw}\n`);
  }

  function* replayFrames(lastEventId, throughEventId) {
    let fd, size;
    try {
      try {
        fd = fs.openSync(eventLogPath, 'r');
        size = fs.fstatSync(fd).size;
      } catch (error) {
        if (fd !== undefined || error.code !== 'ENOENT') throw error;
      }
      // 打开时固定文件边界。压缩换 inode，实时事件从连接的待写队列接续。
      yield;
      const seen = throughEventId === null ? null : new Set();
      if (fd !== undefined) {
        for (const { raw } of fileLines(fd, size, 0, Buffer.allocUnsafe(64 * 1024))) {
          let event;
          try { event = JSON.parse(raw.toString('utf8')); } catch (_) { continue; }
          if (Number(event?.eventId) > Number(lastEventId)
              && (throughEventId === null || event.eventId <= throughEventId)) {
            if (Number.isSafeInteger(event.eventId)) seen?.add(event.eventId);
            yield raw.toString('utf8') + '\n';
          }
        }
      }
      if (seen) yield encodeFrame({ type: 'replay_done', from: lastEventId, through: throughEventId,
        missing: missingEventRanges(lastEventId, throughEventId, seen) });
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  function replayEventsSince(lastEventId, throughEventId = null) {
    const lines = replayFrames(lastEventId, throughEventId);
    // 先取得句柄和边界，连接在 socket 可写后才读取第一帧。
    lines.next();
    return lines;
  }

  // 断路器通知也沿用观察流；只有桥拥有 Telegram token。
  const unnumbered = new Set();
  let waitingForLedger = false;
  let noticeWrites = Promise.resolve();
  let draining = false;
  function notify(text) {
    if (draining) {
      log(`[engine-checkpoint] 停机排空后拒绝新通知 textSha256=${witness(String(text))}`);
      return Promise.reject(new Error('引擎停机中，通知未交接'));
    }
    const waiting = { text: String(text) };
    unnumbered.add(waiting);
    function retain(entry) {
      entry.at ??= now();
      backlog.retain(entry);
    }
    if (sequenceWait && !sequenceReady) retain(waiting);
    const task = noticeWrites.then(async () => {
      lastEventId();
      if (!sequenceReady) {
        for (const entry of unnumbered) retain(entry);
        notifications.watchScan(true);
        await waitForSequence();
        notifications.watchScan(waitingForLedger);
      }
      unnumbered.delete(waiting);
      if (backlog.size()) backlog.retry();
      if (waiting.done) {
        if (backlog.size()) return { durable: waiting.done.promise };
        return;
      }
      const at = now();
      let eventId;
      try { eventId = sequence.allocate(); }
      catch (error) {
        waiting.at = at;
        retain(waiting);
        log(`[engine-checkpoint] 通知未编号，保留原文等待重试 at=${at} textSha256=${witness(waiting.text)}：${diagnosticError(error)}`);
        throw Object.assign(new Error(error.message, { cause: error }), { durable: waiting.done.promise });
      }
      const full = { type: 'notify', at, eventId, text: String(text) };
      const raw = JSON.stringify(full);
      let observed;
      return notifications.save(full, raw, retain => {
        observed = appendEvent(eventId, raw, retain, observed !== undefined);
        return observed;
      }, () => {
        if (observed !== null) publishLine(raw + '\n');
      });
    });
    noticeWrites = task.catch(() => {});
    return task;
  }

  function reportUnsavedNotifications() {
    notifications.reportUnsaved();
    for (const entry of new Set([...unnumbered, ...backlog.entries()])) {
      if (entry.reported) continue;
      entry.reported = true;
      log(`[engine-checkpoint] 停机未保全未编号通知 at=${entry.at ?? now()} textSha256=${witness(String(entry.text))}`);
    }
  }

  return { publish, notify, replayEventsSince, ledgerId: notifications.identify,
    notificationStatus(recheck) {
      const status = notifications.notificationStatus(recheck);
      if (backlog.size()) status.notificationPending = (status.notificationPending || 0) + backlog.size();
      if (sequence.failure() || !sequenceReady) {
        status.notificationStatus = 'unavailable';
        status.eventSequenceIssue = sequence.failure() ? '事件高水位取号失败，请核对高水位、观察账和写入权限' : '交接扫描尚未完成，等待重新核对';
        status.notificationIssue ??= status.eventSequenceIssue;
      }
      if (uncheckedObservation && (uncheckedObservation !== 'ENOENT' || sequence.failure()) || eventLogFailureLogged) {
        status.observationIssue = '观察账不可用，请核对原件和权限';
      }
      const gap = sequence.eventVoid();
      if (gap && sequenceReady && !sequence.failure() && !status.notificationStatus
          && status.eventLedgerId === gap.ledgerId) status.eventVoid = gap;
      return status;
    },
    watchNotificationLedger(waiting) {
      waitingForLedger = waiting;
      notifications.watchScan(waiting || (!sequenceReady && (unnumbered.size > 0 || frames.length > 0)));
    },
    // 只有持有套接字的引擎可清理，首次取号前完成。
    recoverNotificationTemps({ resume = false } = {}) {
      recoverOnFirstUse = true;
      sequenceReady = false;
      // 即使从未有客户端连接，持锁的守护进程也要接管上一任留下的原件。
      if (resume) idleRecovery = setImmediate(() => { if (recoverOnFirstUse) lastEventId(); }).unref();
    },
    closeNotifications() {
      clearImmediate(idleRecovery);
      closeFrames();
      backlog.close();
      sequenceWait?.reject(new Error('通知高水位尚未核对'));
      return notifications.close();
    },
    drainNotifications(signal = AbortSignal.timeout(100_000)) {
      // 固定最后一笔已接收的通知，排空期间仍让队列内的通知正常取号。
      draining = true;
      if (recoverOnFirstUse) lastEventId();
      return notifications.drain(signal, noticeWrites.then(backlog.drain)).finally(backlog.close).catch(error => {
        reportUnsavedNotifications();
        sequenceWait?.reject(error);
        throw error;
      });
    },
    finishSequence() {
      closeFrames();
      sequence.finish();
    },
    reportUnsavedNotifications,
    replayAnchor() {
      const last = lastEventId();
      return sequenceReady && !sequence.failure() ? last : undefined;
    },
    lastEventId };
}

module.exports = { createEventStream };

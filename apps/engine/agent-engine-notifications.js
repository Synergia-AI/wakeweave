// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { readCheckpoint, CHECKPOINT_FILE, parseLedger, hasObservationHistory, ledgerPath, readLedgerId, outboxPath, outboxName, publishFile, syncDirectory, witness,
  parseOutboxName, decodeOutbox } = require('../../core/session/agent-delivery-checkpoint-file.cjs');
const { list, preserve, syncFolder, recoverTemps } = require('./agent-engine-notification-temps.js');

function createEngineNotifications(eventLogPath, log, onLedgerReady) {
  const folder = outboxPath(eventLogPath);
  const file = ledgerPath(eventLogPath);
  const waiting = new Map();
  let ledgerId, issue, ledgerRequired, initialized, retryTimer, retrying, draining, closed, recovery;

  function identify() {
    if (recovery?.scanIssue()) throw new Error('通知目录尚未核对');
    if (ledgerId && !issue) return ledgerId;
    let id;
    try { id = readLedgerId(eventLogPath); }
    catch (error) { ledgerRequired = true; throw error; }
    if (id === null) {
      const checkpoint = path.join(path.dirname(file), CHECKPOINT_FILE);
      const state = readCheckpoint(checkpoint);
      let observed = false;
      const stat = fs.lstatSync(eventLogPath, { throwIfNoEntry: false });
      if (stat?.isFile() && stat.size) {
        const ledger = parseLedger(fs.readFileSync(eventLogPath, 'utf8'), Infinity, { strict: true });
        observed = [...ledger.rows.values()].some(row => row.msg.type === 'notify'
          && waiting.get(row.eventId)?.witness !== row.witness);
      }
      if (state?.ledgerId || hasObservationHistory(state) || observed
          || fs.lstatSync(checkpoint + '.established', { throwIfNoEntry: false })
          || ledgerId || ledgerRequired || recovery?.pendingLedger()
          || list(folder).some(name => !name.includes('.unreadable-')
            && parseOutboxName(name.split('.tmp-')[0]))) throw new Error('原通知账代缺失');
      id = randomUUID();
      const temp = file + '.tmp-' + id;
      const fd = fs.openSync(temp, 'wx', 0o600);
      try {
        try {
          fs.writeFileSync(fd, id + '\n');
          fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        try { fs.linkSync(temp, file); }
        catch (error) {
          if (error.code !== 'EEXIST') throw error;
          id = readLedgerId(eventLogPath);
        }
        syncFolder(path.dirname(file));
        if (!state && (!stat || stat.isDirectory() || !stat.size)) {
          rememberFirst(checkpoint, 'empty ' + id);
        }
      } finally { fs.unlinkSync(temp); }
    }
    if (!ledgerId) {
      const checkpoint = path.join(path.dirname(file), CHECKPOINT_FILE);
      let state;
      try { state = readCheckpoint(checkpoint); }
      catch (error) {
        // 正式账代可读时由桥保全坏检查点并转人工；不能因拿不到握手身份阻断普通问答。
        if (error.code) throw error;
      }
      if (state?.ledgerId && state.ledgerId !== id) throw new Error('原通知账代已变化');
    }
    if (ledgerId && id !== ledgerId) throw new Error('原通知账代已变化');
    if (issue) syncFolder(path.dirname(file));
    ledgerId = id;
    if (issue) {
      issue = undefined;
      log('[engine-checkpoint] 通知账代恢复，按原身份继续交接');
      queueMicrotask(onLedgerReady);
    }
    return id;
  }

  function report(error) {
    const reason = diagnosticError(error);
    if (issue === reason) return;
    issue = reason;
    try { preserve(file); }
    catch (failure) {
      if (failure.code !== 'ENOENT') log(`[engine-checkpoint] 通知账代原件保全失败：${failure.code || failure.name}`);
    }
    log(`[engine-checkpoint] 通知状态不可用 ledger=${ledgerId ?? '?'}：${reason}`);
  }

  function lastEventId() {
    if (recovery) return recovery.lastEventId();
    try {
      // 正式文件名已占用编号，坏正文也不释放该编号。
      const rows = list(folder).map(parseOutboxName).filter(Boolean);
      let current = ledgerId;
      if (rows.length && !current) {
        try { current = readLedgerId(eventLogPath); } catch (error) { report(error); }
      }
      return rows.reduce((last, row) => !current || row.ledgerId === current ? Math.max(last, row.eventId) : last,
        0);
    } catch (error) {
      report(error);
      return 0;
    }
  }

  function notificationStatus(recheck = true) {
    const scanIssue = recovery?.scanIssue();
    if (scanIssue) {
      if (recheck) recovery.recheck();
      return { notificationStatus: 'unavailable', notificationIssue: `通知高水位尚未核对：${scanIssue}` };
    }
    try {
      if (ledgerId && !issue) {
        if (readLedgerId(eventLogPath) !== ledgerId) throw new Error('原通知账代缺失或已变化');
      } else identify();
    } catch (error) { report(error); }
    return { eventLedgerId: ledgerId,
      ...(issue ? { notificationStatus: 'unavailable', notificationIssue: issue } : {}),
      ...(waiting.size ? { notificationPending: waiting.size } : {}) };
  }

  // 引擎先于桥启动且首封只能落观察账时，留下可核对的首次交接证据。
  // 排他创建，永不替换桥已写的见证。已入账的旧行不能反过来为自己作证。
  function firstNotice(entry, id) {
    if (entry.eventId !== 1) return;
    const checkpoint = path.join(path.dirname(file), CHECKPOINT_FILE);
    rememberFirst(checkpoint, 'first ' + id + ' ' + entry.witness);
  }

  function rememberFirst(checkpoint, proof) {
    const marker = checkpoint + '.established';
    if (fs.lstatSync(checkpoint, { throwIfNoEntry: false }) || fs.lstatSync(marker, { throwIfNoEntry: false })) return;
    try {
      fs.writeFileSync(marker, proof + '\n', { flag: 'wx', mode: 0o600, flush: true });
      syncFolder(path.dirname(file));
    } catch (error) {
      if (error.code !== 'EEXIST') log('[engine-checkpoint] 首次交接见证不可写，缺检查点时需人工核对');
    }
  }

  async function persist(entry) {
    let id;
    try { id = identify(); } catch (error) { report(error); throw error; }
    firstNotice(entry, id);
    initialized ??= fs.promises.mkdir(folder, { recursive: true, mode: 0o700 })
      .then(() => syncDirectory(path.dirname(folder))).catch(error => {
        initialized = undefined;
        throw error;
      });
    await initialized;
    const row = { ledgerId: id, eventId: entry.eventId, witness: entry.witness, raw: entry.raw };
    const name = outboxName(row);
    const target = path.join(folder, name);
    try {
      await publishFile(target, JSON.stringify(row) + '\n', { exclusive: true });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const original = decodeOutbox(await fs.promises.readFile(target, 'utf8'), name);
        if (original.raw !== entry.raw) throw error;
        await syncDirectory(folder);
      } catch (failure) {
        failure.published = true;
        throw failure;
      }
    }
  }

  async function attempt(entry) {
    try {
      await persist(entry);
      confirm(entry);
      if (entry.attempts) log(`[engine-checkpoint] 通知交接已补存 event=${entry.eventId} witness=${entry.witness}`);
      waiting.delete(entry.eventId);
    } catch (error) {
      entry.attempts++;
      entry.nextAt = Date.now() + Math.min(5000, 100 * (2 ** Math.min(6, entry.attempts - 1)));
      const stage = error.published ? '正式名公布结果不明' : '正式名未确认';
      log(`[engine-checkpoint] 通知未能交接 event=${entry.eventId} witness=${entry.witness}：${diagnosticError(error)}；${stage}；保留原文 nextAt=${entry.nextAt}`);
    }
  }

  function confirm(entry) {
    entry.durable = true;
    entry.ack?.resolve();
  }

  async function retry(entry) {
    await attempt(entry);
    if (!entry.durable && entry.observe(true)) {
      confirm(entry);
      entry.broadcast();
    }
  }

  function schedule() {
    clearTimeout(retryTimer);
    if (closed || retrying || !waiting.size) return;
    let earliest = Infinity;
    for (const entry of waiting.values()) earliest = Math.min(earliest, entry.nextAt);
    if (earliest === Infinity) return;
    retryTimer = setTimeout(() => {
      const time = Date.now();
      retrying = Promise.all([...waiting.values()].filter(entry => entry.nextAt <= time).map(retry));
      void retrying.finally(() => { retrying = undefined; schedule(); });
    }, Math.max(0, earliest - Date.now()));
    if (!draining) retryTimer.unref();
  }

  async function save(event, raw, observe, broadcast) {
    const entry = { eventId: event.eventId, at: event.at, text: event.text, witness: witness(raw), raw, observe, broadcast,
      durable: false, attempts: 0, nextAt: Infinity };
    waiting.set(entry.eventId, entry);
    await attempt(entry);
    if (observe(!entry.durable)) confirm(entry);
    schedule();
    if (!entry.durable) {
      entry.ack = Promise.withResolvers();
    }
    broadcast();
    if (entry.ack) return { durable: entry.ack.promise };
  }

  function recover(onProgress, readObservation, restoreBacklog) {
    recovery?.close();
    recovery = recoverTemps(eventLogPath, log, onProgress, readObservation, restoreBacklog);
  }

  function close() {
    closed = true;
    clearTimeout(retryTimer);
    recovery?.close();
    return retrying;
  }

  function reportUnsaved() {
    for (const entry of waiting.values()) {
      if (entry.durable) continue;
      if (entry.reported) continue;
      entry.reported = true;
      log(`[engine-checkpoint] 停机未保全通知 ledger=${ledgerId ?? '?'} event=${entry.eventId} at=${entry.at} textSha256=${witness(entry.text)}`);
    }
  }

  async function drain(signal, writes) {
    const { promise: deadline, reject } = Promise.withResolvers();
    const onAbort = () => reject(new Error('通知未在停机期限内保全'));
    signal.addEventListener('abort', onAbort, { once: true });
    const finish = async () => {
      await writes;
      const unsaved = [...waiting.values()].filter(entry => !entry.durable);
      if (unsaved.length) {
        draining = true;
        retryTimer?.ref();
        await Promise.all(unsaved.map(entry => entry.ack.promise));
      }
      await close();
      // 交接目录故障时，原行须已同步且仍可逐字读取。重启后的裁剪沿用逐件保护。
      if (waiting.size) {
        const { parseLedger } = require('../../core/session/agent-delivery-checkpoint-file.cjs');
        let rows;
        try { rows = parseLedger(fs.readFileSync(eventLogPath, 'utf8'), Infinity, { strict: true }).rows; }
        catch (error) {
          throw new Error('通知排空未完成，无法核对观察账：' + (error.code || error.name), { cause: error });
        }
        for (const entry of waiting.values()) {
          if (rows.get(entry.eventId)?.raw !== entry.raw) {
            throw new Error('通知排空未完成，观察账缺少原件 event=' + entry.eventId);
          }
        }
      }
    };
    try {
      if (signal.aborted) onAbort();
      await Promise.race([deadline, finish()]);
    } catch (error) {
      close();
      reportUnsaved();
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  return { identify, lastEventId, notificationStatus, save, recover, close, drain, reportUnsaved,
    sequenceChecked: () => !recovery?.scanIssue(),
    watchScan: waiting => recovery?.watchScan(waiting),
    holds: id => waiting.has(id) };
}

module.exports = { createEngineNotifications };

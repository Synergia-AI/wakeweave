// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { CHECKPOINT_FILE, readCheckpoint, ledgerPath, outboxPath, parseOutboxName, decodeOutbox, validLedgerId, identity, witness, MANUAL_TEMP_SUFFIX } =
  require('../../core/session/agent-delivery-checkpoint-file.cjs');

const MAX_ATTEMPTS = 7;
const SCAN_BACKOFF_CAP_MS = 5000;
const readFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const backoff = attempts => Math.min(SCAN_BACKOFF_CAP_MS, 100 * (2 ** Math.min(6, attempts - 1)));
const sameInode = (a, b) => a.dev === b.dev && a.ino === b.ino;
const changed = () => Object.assign(new Error('暂存路径或字节已变化'), { sourceChanged: true });
const reason = error => diagnosticError(error);

function syncFolder(folder) {
  const fd = fs.openSync(folder, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function list(folder) {
  try { return fs.readdirSync(folder).sort(); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function preserve(file, suffix = '.unreadable-original') {
  const saved = file + suffix;
  try { fs.linkSync(file, saved); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  syncFolder(path.dirname(file));
}

function assertNamedInode(file, source) {
  if (!sameInode(fs.lstatSync(file, { bigint: true }), source)) throw changed();
}

function sourceMissing(file) {
  try { fs.lstatSync(file); }
  catch (error) { return error.code === 'ENOENT'; }
  return false;
}

function openOriginal(job, use) {
  const { temp } = job;
  const named = fs.lstatSync(temp, { bigint: true });
  if (job.source && !sameInode(named, job.source)) throw changed();
  if (!named.isFile()) throw Object.assign(new Error('暂存路径非常规文件'), { nonRegular: true });
  job.source ??= named;
  const fd = fs.openSync(temp, readFlags);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || !sameInode(stat, job.source)) throw changed();
    return use(fd, fs.readFileSync(fd));
  } finally { fs.closeSync(fd); }
}

function publishTemp(temp, file, source, fd, bytes) {
  const folder = path.dirname(file);
  assertNamedInode(temp, source);
  let linked = false;
  try {
    fs.linkSync(temp, file);
    linked = true;
  } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const published = fs.lstatSync(file, { bigint: true });
  if (!sameInode(published, source)) {
    // 只撤回本次新建的别名，两个暂存原件和先前已经存在的正式名都保留。
    if (linked) {
      assertNamedInode(file, published);
      fs.unlinkSync(file);
      syncFolder(folder);
    }
    if (!linked && published.isFile()) {
      const previous = fs.openSync(file, readFlags);
      try {
        if (sameInode(fs.fstatSync(previous, { bigint: true }), published) && bytes.equals(fs.readFileSync(previous))) {
          throw new Error('同内容正式档已存在，隔离不同 inode 的暂存副本');
        }
      } finally { fs.closeSync(previous); }
    }
    throw changed();
  }
  // 强杀可能早于临时文件的同步。正式名和文件内容都耐久后才清理临时名。
  fs.fsyncSync(fd);
  syncFolder(folder);
  assertNamedInode(file, source);
  assertNamedInode(temp, source);
  fs.unlinkSync(temp);
  syncFolder(folder);
}

function recoverTemps(eventLog, log, onProgress, readObservation, restoreBacklog) {
  const ledger = ledgerPath(eventLog);
  const folder = outboxPath(eventLog);
  const parent = path.dirname(ledger);
  const prefix = path.basename(ledger) + '.tmp-';
  const pending = new Set();
  const ledgerJobs = new Set();
  let id, timer, scanIssue, scanAt, probeAt, scanWaiting, closed, lastEventId = 0, scanAttempts = 0;

  function manual(job, error, { isolate = false, sync = false } = {}) {
    const { temp, label, row } = job;
    try {
      if (isolate && error.nonRegular) {
        const suffix = row ? MANUAL_TEMP_SUFFIX : '.unreadable-original';
        fs.renameSync(temp, temp + '.unreadable-' + randomUUID() + suffix);
        syncFolder(path.dirname(temp));
      } else {
        if (sync) openOriginal(job, fd => fs.fsyncSync(fd));
        const source = isolate ? fs.lstatSync(temp, { bigint: true }) : undefined;
        preserve(temp, isolate ? undefined : MANUAL_TEMP_SUFFIX);
        if (isolate) {
          assertNamedInode(temp + '.unreadable-original', source);
          assertNamedInode(temp, job.source ?? source);
          fs.unlinkSync(temp);
          syncFolder(path.dirname(temp));
        }
      }
    } catch (failure) {
      log(`[engine-checkpoint] 引擎通知残件保全失败 ${label}：${failure.code || failure.name}`);
      if (sync && row) return false;
    }
    log(`[engine-checkpoint] 引擎通知残件待人工处理 ${label}：${reason(error)}`);
    return true;
  }

  function defer(job, error) {
    job.attempts++;
    if (job.attempts === 1) log(`[engine-checkpoint] 引擎通知残件等待重试 ${job.label}：${diagnosticError(error)}`);
    if (job.attempts >= MAX_ATTEMPTS && (!job.row || job.proof)
        && manual(job, error, { sync: Boolean(job.proof) })) return;
    job.nextAt = Date.now() + backoff(job.attempts);
    pending.add(job);
  }

  function reserve(row) {
    if (row && (id === undefined || row.ledgerId === id)) lastEventId = Math.max(lastEventId, row.eventId);
  }

  function attempt(job) {
    const { temp, label, row, file } = job;
    try {
      openOriginal(job, (fd, bytes) => {
        const proof = witness(bytes);
        if (job.proof && job.proof !== proof) throw changed();
        const body = bytes.toString('utf8');
        if (row) {
          decodeOutbox(body, path.basename(file));
          job.proof = proof;
          reserve(row);
          if (id === undefined && [...ledgerJobs].some(candidate => pending.has(candidate))) {
            throw Object.assign(new Error('账代仍在恢复'), { code: 'EAGAIN' });
          }
          if (row.ledgerId !== id) {
            manual(job, new Error('通知原件账代无法核对'));
            return;
          }
        } else {
          const value = body.trim();
          const prior = readCheckpoint(path.join(parent, CHECKPOINT_FILE))?.ledgerId;
          if (prior && prior !== value) throw new Error('原通知账代已变化');
          if (!validLedgerId(value) || (id !== undefined ? id !== value
            : [...job.known].some(other => other !== value))) throw new Error('账代无法唯一核对');
        }
        job.proof = proof;
        publishTemp(temp, file, job.source, fd, bytes);
        if (!row) id = body.trim();
      });
    } catch (error) {
      if (error.code === 'ENOENT' && sourceMissing(temp)) {
        log(`[engine-checkpoint] 引擎通知残件已消失 ${label}`);
      } else if (error.sourceChanged) {
        manual(job, error);
      } else if (error.code && error.code !== 'ELOOP' && error.code !== 'EISDIR') {
        reserve(row);
        defer(job, error);
      } else {
        manual(job, error, { isolate: true });
      }
    }
  }

  function discover() {
    const parentNames = new Set(list(parent));
    const candidates = [...parentNames].filter(name => name.startsWith(prefix) && !name.includes('.unreadable-')
      && !name.endsWith(MANUAL_TEMP_SUFFIX) && !parentNames.has(name + MANUAL_TEMP_SUFFIX));
    const names = list(folder);
    // 正式文件名已占用编号，坏正文也不释放该编号。
    restoreBacklog?.(names);
    const rows = names.map(name => parseOutboxName(name.split('.tmp-')[0]));
    const known = new Set(rows.flatMap((row, index) => row && !names[index].includes('.unreadable-') ? [row.ledgerId] : []));
    let current;
    try { current = fs.readFileSync(ledger, 'utf8').trim(); }
    catch (error) { if (!['ENOENT', 'EISDIR'].includes(error.code)) throw error; }
    lastEventId = Math.max(lastEventId, readObservation?.() ?? 0);
    id = validLedgerId(current) ? current : undefined;
    for (const name of candidates) {
      const temp = path.join(parent, name);
      const job = { temp, file: ledger, label: `账代 ${name}`, known, attempts: 0 };
      try {
        const stat = fs.lstatSync(temp, { bigint: true });
        if (!stat.isFile()) {
          manual(job, Object.assign(new Error('暂存路径非常规文件'), { nonRegular: true }), { isolate: true });
          continue;
        }
        job.source = stat;
      } catch (error) {
        if (error.code === 'ENOENT') {
          log(`[engine-checkpoint] 引擎通知残件已消失 ${job.label}`);
          continue;
        }
      }
      ledgerJobs.add(job);
    }
    const unique = ledgerJobs.size === 1;
    for (const job of ledgerJobs) {
      if (!id && !unique) {
        manual(job, new Error('账代无法唯一核对'), { isolate: true });
        ledgerJobs.delete(job);
        continue;
      }
      attempt(job);
      if (!pending.has(job)) ledgerJobs.delete(job);
    }
    const manualNames = new Set(names.filter(name => name.endsWith(MANUAL_TEMP_SUFFIX)));
    for (const [index, name] of names.entries()) {
      const row = rows[index];
      if (!row) continue;
      const marker = name.indexOf('.tmp-');
      if (marker === -1 || manualNames.has(name)) { reserve(row); continue; }
      if (name.includes('.unreadable-') || manualNames.has(name + MANUAL_TEMP_SUFFIX)) continue;
      const file = path.join(folder, name.slice(0, marker));
      attempt({ temp: path.join(folder, name), file, label: identity(row), row, attempts: 0 });
    }
  }

  function scan() {
    scanAt = undefined;
    probeAt = undefined;
    try {
      discover();
      scanIssue = undefined;
    } catch (error) {
      scanIssue = error.code || error.name;
      if (++scanAttempts === 1 || scanAttempts >= MAX_ATTEMPTS) {
        log(`[engine-checkpoint] 引擎通知残件无法核对：${scanIssue}`);
      }
      if (scanAttempts < MAX_ATTEMPTS) scanAt = Date.now() + backoff(scanAttempts);
    }
  }

  function schedule() {
    clearTimeout(timer);
    timer = undefined;
    if (closed) return;
    // 快重试耗尽后，只在有人等高水位或账代时按通知退避的上限间隔探测。
    if (scanWaiting && scanAttempts >= MAX_ATTEMPTS && scanAt === undefined) {
      probeAt ??= Date.now() + SCAN_BACKOFF_CAP_MS;
    } else probeAt = undefined;
    let next = scanAt ?? probeAt ?? Infinity;
    for (const job of pending) next = Math.min(next, job.nextAt);
    if (next === Infinity) return;
    timer = setTimeout(() => {
      timer = undefined;
      const now = Date.now();
      if (scanAt !== undefined && scanAt <= now) scan();
      else if (probeAt !== undefined && probeAt <= now) {
        probeAt = undefined;
        // 高水位已经确认时，只让恢复回调复查仍在等的账代。
        if (scanIssue) scan();
      }
      for (const job of [...pending]) {
        if (job.nextAt > now) continue;
        pending.delete(job);
        attempt(job);
        if (!pending.has(job)) ledgerJobs.delete(job);
      }
      onProgress();
      schedule();
    }, Math.max(0, next - Date.now()));
    timer.unref();
  }

  scan();
  schedule();
  return {
    lastEventId: () => lastEventId,
    scanIssue: () => scanIssue,
    pendingLedger: () => ledgerJobs.size > 0,
    recheck() {
      if (closed || !scanIssue || scanAttempts < MAX_ATTEMPTS || scanAt !== undefined || probeAt !== undefined) return;
      scanAt = Date.now();
      schedule();
    },
    watchScan(waiting) {
      if (closed || scanWaiting === waiting) return;
      scanWaiting = waiting;
      schedule();
    },
    close() { closed = true; clearTimeout(timer); },
  };
}

module.exports = { list, preserve, syncFolder, recoverTemps };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { outboxPath, outboxName, witness, decodeOutbox } = require('../../core/session/agent-delivery-checkpoint-file.cjs');
const { syncFolder } = require('./agent-engine-notification-temps.js');

// 只在不能取号时启用。隐藏名是唯一所有者，正式交接由同目录的原子改名完成。
// 强杀时目录里只会有待编号名或正式名，桥不读取准备中的文件。
function createNotificationBacklog({ eventLog, log, issue, broadcast }) {
  const folder = outboxPath(eventLog);
  const jobs = new Map();
  let timer, closed, backoff = 100;

  function replace(file, data) {
    const tmp = file + '.new';
    fs.writeFileSync(tmp, JSON.stringify(data) + '\n', { mode: 0o600, flush: true });
    fs.renameSync(tmp, file);
    syncFolder(folder);
  }

  function persist(job) {
    if (job.saved) return;
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    syncFolder(path.dirname(folder));
    const { at, text } = job;
    replace(job.file, { at, text, witness: witness(JSON.stringify([at, text])) });
    job.saved = true;
  }

  function restore(names) {
    const present = new Set(names);
    for (const name of names) {
      const match = /^(\.waiting-[a-f0-9-]{36})(\.new)?$/.exec(name);
      if (!match) continue;
      const file = path.join(folder, match[1]);
      if (jobs.has(file)) continue;
      // 初次同步后、改名前崩溃时仅有 .new。若两个名字都在，仍以已提交的原件为准。
      jobs.set(file, { file, saved: true, staging: !present.has(match[1]) });
    }
    schedule();
  }

  function read(job) {
    if (job.text !== undefined) return;
    const source = job.staging ? job.file + '.new' : job.file;
    const fd = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    let data;
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error('原件不是普通文件');
      data = JSON.parse(fs.readFileSync(fd, 'utf8'));
    } finally { fs.closeSync(fd); }
    // 若上次已写好交接格式却未改正式名，该号从未公布，按恢复后的高水位重新取号。
    const { at, text } = data.raw ? JSON.parse(decodeOutbox(JSON.stringify(data), outboxName(data)).raw) : data;
    if (!Number.isFinite(at) || typeof text !== 'string'
        || (!data.raw && data.witness !== witness(JSON.stringify([at, text])))) throw new Error('原件见证不符');
    if (job.staging) {
      fs.renameSync(source, job.file);
      job.staging = false;
      syncFolder(folder);
    }
    Object.assign(job, { at, text });
  }

  function failure(job, error) {
    const reason = diagnosticError(error);
    if (job.reason === reason) return;
    job.reason = reason;
    log(`[engine-checkpoint] 未编号通知等待恢复 ${path.basename(job.file)}：${reason}`);
  }

  function retain(entry) {
    if (entry.file) return;
    entry.file = path.join(folder, '.waiting-' + randomUUID());
    entry.done = Promise.withResolvers();
    jobs.set(entry.file, entry);
    try { persist(entry); }
    catch (error) { failure(entry, error); }
    schedule();
  }

  function promote(job) {
    read(job);
    persist(job);
    if (!job.published) {
      issue((ledgerId, eventId) => {
        const raw = JSON.stringify({ type: 'notify', at: job.at, eventId, text: job.text });
        const row = { ledgerId, eventId, witness: witness(raw), raw };
        replace(job.file, row);
        fs.renameSync(job.file, path.join(folder, outboxName(row)));
        job.published = { eventId, raw };
      });
    }
    // 改名之后目录同步失败也只重试同步，绝不能重新取号。
    let synced = false;
    try {
      syncFolder(folder);
      synced = true;
    } finally {
      // 若目录暂时不能同步，立即同步观察账作为第二份证据。后续只补同步，不再广播旧号。
      if (!job.observed) {
        job.observed = true;
        broadcast(job.published, !synced);
      }
    }
    jobs.delete(job.file);
    job.done?.resolve();
  }

  function retry() {
    clearTimeout(timer);
    timer = undefined;
    if (closed) return;
    for (const job of jobs.values()) {
      try { promote(job); }
      catch (error) { failure(job, error); }
    }
    backoff = jobs.size ? Math.min(5000, backoff * 2) : 100;
    schedule();
  }

  function schedule() {
    if (closed || timer || !jobs.size) return;
    timer = setTimeout(retry, backoff);
    timer.unref();
  }

  function drain() {
    retry();
    return Promise.all([...jobs.values()].map(job => {
      job.done ??= Promise.withResolvers();
      return job.done.promise;
    }));
  }

  function close() {
    closed = true;
    clearTimeout(timer);
  }

  return { retain, restore, retry, drain, close, size: () => jobs.size, entries: () => jobs.values() };
}

module.exports = { createNotificationBacklog };

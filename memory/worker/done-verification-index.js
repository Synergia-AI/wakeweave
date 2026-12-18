// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const fs = require('node:fs');
const path = require('node:path');
const { hash } = require('node:crypto');
const { readDerived, writeDerived } = require('../../core/durable/derived-file.js');

const VERSION = 'done-continuations-1';
// 进度一直对得上时也隔一阵重列一次，旧版接手或崩溃后要补看的文件有个上限。
const RELIST_AFTER = 1000;

function identity(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
}

// 终态文件只靠原子改名进出目录，目录的修改时间没变就没有增删和替换。权限重设只动 ctime，不算变化。
function directoryStamp(directory) {
  const { dev, ino, size, mtimeNs } = fs.statSync(directory, { bigint: true });
  return [dev, ino, size, mtimeNs].join('/');
}

function openIndex(file) {
  try {
    const { rows, digest } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (hash('sha256', JSON.stringify(rows)) === digest) return new Map(rows);
  } catch (_) { /* 首开、旧版或中断的派生缓存 */ }
  return new Map();
}

function continuation(job) {
  if (!['fold-request', 'fold-maintenance'].includes(job.type)) return null;
  const semantic = job.result?.organized?.semantic || job.result?.semantic;
  if (!semantic?.packetIds?.length && !job.result?.organized?.enqueued?.packetIds?.length) return null;
  if (semantic?.status !== 'budget-exceeded' && !(semantic?.pendingCount > 0)) return null;
  return { type: 'semantic-continuation', idempotencyKey: `${job.jobId}:semantic-continuation`,
    payload: { packetIds: semantic.packetIds || job.result.organized.enqueued.packetIds } };
}

/**
 * 已完成任务里还有后续要派的那几个。两份派生文件都能随时删，删了就从 done 原件重建：
 *   done-verification-index.json —— 确定无需补验的终态文件清单，旧版也在用；
 *   done-continuations.json      —— 目录没变时启动要看的全部内容：两个终态目录的修改时间和未了结的文件名。
 */
class DoneContinuations {
  constructor({ queue, save }) {
    this.queue = queue;
    this.save = save;
    this.listFile = path.join(queue.directory, 'done-verification-index.json');
    this.progressFile = path.join(queue.directory, 'done-continuations.json');
    this.progress = null;
  }

  resume() {
    const saved = readDerived(this.progressFile);
    const current = saved?.version === VERSION && Array.isArray(saved.open) && saved.unlisted < RELIST_AFTER && this._unchanged(saved);
    // 目录的样子先取后列。列的途中有人写入，下次启动就会发现对不上。
    const progress = current ? saved : { version: VERSION, ...this._stamps(), unlisted: 0 };
    const { queued, open } = current ? this._review(saved.open) : this._relist();
    this.progress = { ...progress, open };
    this._persist();
    return queued;
  }

  /** 包住一次终态写入。写之前目录还对得上，写之后才接着记；对不上就作废，下次启动重列。 */
  record(job, write) {
    const progress = this.progress && this._unchanged(this.progress) ? this.progress : null;
    this.progress = null;
    write();
    if (!progress) return;
    try {
      if (job && continuation(job)) progress.open.push(`${job.jobId}.json`);
      this.progress = { ...progress, ...this._stamps(), unlisted: progress.unlisted + 1 };
      this._persist();
    } catch (_) { /* 终态已经写成，派生进度记不下去只是下次重列 */ }
  }

  _stamps() { return { done: directoryStamp(this.queue.doneDir), failed: directoryStamp(this.queue.failedDir) }; }

  _unchanged(progress) {
    try {
      const { done, failed } = this._stamps();
      return done === progress.done && failed === progress.failed;
    } catch (_) { return false; }
  }

  _persist() { if (this.progress) writeDerived(this.progressFile, this.progress); }

  // 后续任务本身也进了终态，这一份才算了结。还在排队、在跑或读不了的留着，下次启动照旧核对。
  _review(names, onPlain = () => {}) {
    const open = [];
    let queued = 0;
    for (const name of names) {
      const { job, stamp } = this._inspect(name);
      const input = job && continuation(job);
      if (input) {
        const { jobId, duplicate } = this.queue.enqueue(input);
        if (!duplicate) queued++;
        if (this.queue.isTerminal(`${jobId}.json`)) continue;
      } else if (job && stamp) {
        onPlain(name, stamp);
        continue;
      }
      open.push(name);
    }
    return { queued, open };
  }

  // 目录变过：旧版跑过、崩溃、人工增删，或第一次启动。已知无需补验的只核对文件身份，其余逐份读。
  _relist() {
    const known = openIndex(this.listFile), next = new Map(), unseen = [];
    for (const name of fs.readdirSync(this.queue.doneDir).filter(file => file.endsWith('.json'))) {
      const stamp = this._identityOf(name);
      if (stamp !== null && known.get(name) === stamp) next.set(name, stamp);
      else unseen.push(name);
    }
    const unchanged = next.size;
    const result = this._review(unseen, (name, stamp) => next.set(name, stamp));
    if (next.size !== unchanged || next.size !== known.size) {
      const rows = [...next];
      try { this.save(this.listFile, { rows, digest: hash('sha256', JSON.stringify(rows)) }); }
      catch (error) { this.queue.log(`[memory-worker] 补验索引未保存：${diagnosticError(error)}`); }
    }
    return result;
  }

  _identityOf(name) {
    try { return identity(fs.statSync(path.join(this.queue.doneDir, name), { bigint: true })); } catch (_) { return null; }
  }

  // 一个坏的 done 文件不能让 worker 启动就崩；跳过、记日志，原件不动
  _inspect(name) {
    const skip = reason => {
      this.queue.log(`[memory-worker] 跳过读不了的 done 记录 ${name}：${reason}`);
      return {};
    };
    let fd;
    try {
      fd = fs.openSync(path.join(this.queue.doneDir, name), 'r');
      const stamp = identity(fs.fstatSync(fd, { bigint: true }));
      const job = JSON.parse(fs.readFileSync(fd, 'utf8'));
      if (!job || typeof job !== 'object') return skip('not_object');
      return { job, stamp: identity(fs.fstatSync(fd, { bigint: true })) === stamp ? stamp : null };
    } catch (error) {
      return skip(error?.code || error?.name || 'unreadable');
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }
}

module.exports = { DoneContinuations };

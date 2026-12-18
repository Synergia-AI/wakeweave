// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const fs = require('node:fs');
const path = require('node:path');
const { PendingDueIndex } = require('./pending-due-index');
const { acquireInstanceLock } = require('../../core/durable/instance-lock');
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');
const { DoneContinuations } = require('./done-verification-index');
const { createHash, randomUUID } = require('node:crypto');

function fsyncDir(directory, required = false) {
  try {
    const fd = fs.openSync(directory, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch (error) { if (required) throw error; }
}

function atomicWrite(filePath, value, durableTicket = false) {
  const directory = path.dirname(filePath);
  const tmp = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.chmodSync(directory, 0o700);
    fs.writeFileSync(tmp, `${JSON.stringify(value)}\n`, { encoding: 'utf8', mode: 0o600 });
    const fd = fs.openSync(tmp, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch (error) {
    if (durableTicket) {
      error.cardWriterResumeUncommitted = true;
      try { fs.unlinkSync(tmp); } catch (_) {}
    }
    throw error;
  }
  fs.renameSync(tmp, filePath);
  fs.chmodSync(filePath, 0o600);
  fsyncDir(directory, durableTicket);
}

function stableJobId(job) {
  const identity = job.idempotencyKey || (job.type === 'fold-maintenance'
    ? JSON.stringify({
        type: job.type,
        sourceRange: job.sourceRange || null,
        rounds: (job.rounds || []).map((round) => ({
          ts: round.ts || null,
          causalIds: round.causalIds || [],
          sourceMessageId: round.sourceMessageId || null,
        })),
      })
    : randomUUID());
  return createHash('sha256').update(String(identity), 'utf8').digest('hex');
}

function relayRegistrationName(directory) {
  return `.card-writer-relay-${createHash('sha256').update(directory).digest('hex').slice(0, 32)}.registry`;
}

class MemoryWorkerQueue {
  constructor({
    directory,
    clock = () => new Date().toISOString(),
    leaseMs = 30 * 60 * 1000,
    log = console.error,
  } = {}) {
    if (!directory) throw new Error('MemoryWorkerQueue 缺少 directory');
    this.directory = path.resolve(directory);
    this.pendingDir = path.join(this.directory, 'pending');
    this.runningDir = path.join(this.directory, 'running');
    this.doneDir = path.join(this.directory, 'done');
    this.failedDir = path.join(this.directory, 'failed');
    this.clock = clock;
    this.leaseMs = Math.max(60_000, Number(leaseMs) || 30 * 60 * 1000);
    this.log = typeof log === 'function' ? log : () => {};
    this.cardWriterRelays = new Set();
    this.continuations = new DoneContinuations({ queue: this, save: atomicWrite });
    for (const dir of [this.directory, this.pendingDir, this.runningDir, this.doneDir, this.failedDir]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
    }
  }

  _quarantineCorruptPending(name, error, { terminal = true } = {}) {
    const pending = path.join(this.pendingDir, name);
    const failed = path.join(this.failedDir, name);
    let destination = terminal && !fs.existsSync(failed) ? failed : null;
    if (!destination) {
      destination = path.join(
        this.failedDir,
        `${name}.corrupt-${Date.now()}-${randomUUID()}`,
      );
    }
    try {
      fs.renameSync(pending, destination);
    } catch (renameError) {
      if (renameError.code === 'ENOENT') return false;
      throw renameError;
    }
    fsyncDir(this.pendingDir);
    fsyncDir(this.failedDir);
    this.log(
      `[memory-worker] 隔离损坏 pending job=${name.slice(0, -5)} code=${error?.code || error?.name || 'invalid_job'}`,
    );
    return true;
  }

  _pendingSupersedesRunning(name) {
    const pending = path.join(this.pendingDir, name);
    if (!fs.existsSync(pending)) return false;
    try {
      const job = JSON.parse(fs.readFileSync(pending, 'utf8'));
      if (!job || typeof job !== 'object' || Array.isArray(job)
        || String(job.jobId || '') !== name.slice(0, -5)) {
        const invalid = new Error('pending job envelope invalid');
        invalid.code = 'INVALID_MEMORY_WORKER_JOB';
        throw invalid;
      }
      return true;
    } catch (error) {
      if (error instanceof SyntaxError || error?.code === 'INVALID_MEMORY_WORKER_JOB') {
        // A corrupt sibling is not a committed retry and cannot discard the
        // still-valid running copy. Preserve it as a non-terminal sidecar.
        this._quarantineCorruptPending(name, error, { terminal: false });
        return false;
      }
      if (error?.code === 'ENOENT') return false;
      throw error;
    }
  }

  diagnostics() {
    const counts = {}, running = [], issues = [];
    for (const [state, directory] of Object.entries({ pending: this.pendingDir, running: this.runningDir, done: this.doneDir, failed: this.failedDir })) {
      let names;
      try { names = fs.readdirSync(directory).filter(name => /^[a-f0-9]{64}\.json$/.test(name)); }
      catch (error) { issues.push({ state, code: error.code === 'ENOENT' ? 'missing_directory' : 'unreadable_directory' }); continue; }
      counts[state] = names.length;
      if (state !== 'running') continue;
      for (const name of names.slice(0, 8)) {
        const file = path.join(directory, name);
        try {
          const stat = fs.statSync(file);
          if (stat.size > 256 * 1024) { running.push({ jobId: name.slice(0, -5), detail: 'large_job_not_read', bytes: stat.size }); continue; }
          const job = JSON.parse(fs.readFileSync(file, 'utf8'));
          running.push({ jobId: name.slice(0, -5), type: ['fold-request', 'fold-maintenance', 'semantic-continuation', 'card-maintenance', 'snapshot', 'lookup'].includes(job.type) ? job.type : 'other',
            stage: typeof job.progress?.stage === 'string' && /^[a-z-]{1,40}$/.test(job.progress.stage) ? job.progress.stage : job.type === 'semantic-continuation' ? 'verify-rest' : 'fold',
            attempts: Number(job.attempts) || 0, checkpointAt: typeof job.checkpointAt === 'string' && Number.isFinite(Date.parse(job.checkpointAt)) ? job.checkpointAt : null,
            semantic: job.progress?.semantic ? {
              status: ['pending', 'verified', 'needs-review', 'budget-exceeded', 'disabled'].includes(job.progress.semantic.status) ? job.progress.semantic.status : 'other',
              verifiedCount: Number(job.progress.semantic.verifiedCount) || 0, pendingCount: Number(job.progress.semantic.pendingCount) || 0,
            } : null,
            modifiedAt: stat.mtime.toISOString() });
        } catch (error) { issues.push({ state, jobId: name.slice(0, -5), code: error.code === 'ENOENT' ? 'changed_during_read' : 'unreadable_job' }); }
      }
    }
    return { measuredAt: this.clock(), counts, running, runningTruncated: (counts.running || 0) > running.length,
      observation: 'file-state-not-completion-or-worker-liveness-proof', issues };
  }

  enqueue(input) {
    const jobId = stableJobId(input);
    const job = {
      schemaVersion: 1,
      jobId,
      type: String(input.type || 'fold-maintenance'),
      idempotencyKey: input.idempotencyKey || null,
      createdAt: input.createdAt || this.clock(),
      attempts: 0,
      rounds: Array.isArray(input.rounds) ? input.rounds : [],
      payload: input.payload || null,
      sourceRange: input.sourceRange || null,
      // 到点才可领取（claimNext 已经认这个字段）；不给就是立刻可领。
      ...(Number.isFinite(input.availableAt) ? { availableAt: input.availableAt } : {}),
    };
    const destinations = [this.pendingDir, this.runningDir, this.doneDir, this.failedDir]
      .map((dir) => path.join(dir, `${jobId}.json`));
    if (destinations.some((file) => fs.existsSync(file))) return { jobId, duplicate: true };
    atomicWrite(destinations[0], job);
    this.pendingIndex?.changed(`${jobId}.json`);
    return { jobId, duplicate: false };
  }

  _recoverExpired(names) {
    const now = Date.now();
    for (const name of names) {
      const running = path.join(this.runningDir, name);
      // done/failed are terminal. pending is the newer retry/yield commit:
      // retry() writes it before deleting the old running lease.
      if ([this.doneDir, this.failedDir]
        .some((directory) => fs.existsSync(path.join(directory, name)))
        || this._pendingSupersedesRunning(name)) {
        try { fs.unlinkSync(running); } catch (_) {}
        fsyncDir(this.runningDir);
        continue;
      }
      let stat;
      try { stat = fs.statSync(running); } catch (_) { continue; }
      if (now - stat.mtimeMs < this.leaseMs) continue;
      const pending = path.join(this.pendingDir, name);
      try {
        fs.renameSync(running, pending);
        this.pendingIndex?.changed(name);
        fsyncDir(this.runningDir);
        fsyncDir(this.pendingDir);
      } catch (_) {}
    }
  }

  // 折叠任务每次都把进程弄死时，恢复也走 worker 抛错那条路的「每 30 分钟再试」
  // （次数回到上限前一格、写 availableAt），不热循环、不判死。maxAttempts 与 createMemoryWorker 默认值一致。
  recoverAllRunning({ maxAttempts = 5, keepAliveTypes = ['fold-request', 'fold-maintenance'], backoffMs = 30 * 60 * 1000 } = {}) {
    let recovered = 0;
    for (const name of fs.readdirSync(this.runningDir).filter((value) => /^[a-f0-9]{64}\.json$/.test(value))) {
      const running = path.join(this.runningDir, name);
      const done = path.join(this.doneDir, name);
      const failed = path.join(this.failedDir, name);
      const pending = path.join(this.pendingDir, name);
      try {
        // Terminal records win. A pending sibling is the committed retry/yield
        // written before cleanup of the stale running lease.
        if (fs.existsSync(done) || fs.existsSync(failed) || this._pendingSupersedesRunning(name)) {
          fs.unlinkSync(running);
          fsyncDir(this.runningDir);
          continue;
        }
        let job = null;
        try { job = JSON.parse(fs.readFileSync(running, 'utf8')); } catch (_) { job = null; }
        if (job && keepAliveTypes.includes(job.type) && Number(job.attempts || 0) >= maxAttempts) {
          // 先写 pending 再删 running，和 retry() 同序；中途崩了由 _pendingSupersedesRunning 认新的
          atomicWrite(pending, { ...job, _file: undefined, attempts: maxAttempts - 1,
            availableAt: Date.now() + backoffMs });
          fs.unlinkSync(running);
          fsyncDir(this.runningDir);
          this.pendingIndex?.changed(name);
          this.log(`[memory-worker] 恢复 job=${name.slice(0, -5)} type=${job.type}：已领 ${job.attempts} 次仍在执行中退出，${Math.round(backoffMs / 60000)} 分钟后再试`);
          recovered += 1;
          continue;
        }
        fs.renameSync(running, pending);
        this.pendingIndex?.changed(name);
        fsyncDir(this.runningDir);
        fsyncDir(this.pendingDir);
        recovered += 1;
      } catch (error) {
        if (!['ENOENT', 'EEXIST'].includes(error.code)) throw error;
      }
    }
    return recovered;
  }

  resumeIncompleteVerifications() { return this.continuations.resume(); }

  _readPending(name) {
    try {
      const job = JSON.parse(fs.readFileSync(path.join(this.pendingDir, name), 'utf8'));
      if (!job || typeof job !== 'object' || Array.isArray(job) || String(job.jobId || '') !== name.slice(0, -5)) {
        throw Object.assign(new Error('pending job envelope invalid'), { code: 'INVALID_MEMORY_WORKER_JOB' });
      }
      return job;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      if (!(error instanceof SyntaxError) && error.code !== 'INVALID_MEMORY_WORKER_JOB') throw error;
      this._quarantineCorruptPending(name, error);
      return null;
    }
  }

  _index() {
    // 仅领取方持有索引。只负责投递的引擎不读取队列、不持有监听句柄。
    return this.pendingIndex ??= new PendingDueIndex({
      pendingDir: this.pendingDir, doneDir: this.doneDir, failedDir: this.failedDir,
      load: (name, stat, unchanged) => this._pendingHeader(name, stat, unchanged),
    });
  }

  watchPending(wake) {
    const index = this._index();
    index.watch(wake);
    return () => index.stopWatching();
  }

  isTerminal(name) {
    return fs.existsSync(path.join(this.doneDir, name)) || fs.existsSync(path.join(this.failedDir, name));
  }

  _terminal(name) {
    if (!this.isTerminal(name)) return false;
    try { fs.unlinkSync(path.join(this.pendingDir, name)); }
    catch (error) { if (error.code !== 'ENOENT') this._index().retryCleanup(name); }
    fsyncDir(this.pendingDir);
    return true;
  }

  _pendingHeader(name, stat, unchanged) {
    const job = unchanged ? null : this._readPending(name);
    if (!unchanged && !job) return null;
    if (this._terminal(name)) return null;
    if (unchanged) return undefined;
    // A successful stage rejoins the tail, rather than its hash winning every poll.
    // 只存排序与延时字段；按折叠、卡片、补验的顺序领取时读回完整信封。
    const mtime = Number(stat.mtimeNs / 1000000000n) * 1000 + Number(stat.mtimeNs % 1000000000n) / 1000000;
    return { name, availableAt: Number(job.availableAt || 0), mtime,
      // 折叠在事件卡和其他后台任务前，以免整理工作阻塞必要的上下文压缩。
      // 周期卡排在历史核验余量前。折叠会持续补充核验队列，若卡片垫底可能一直得不到执行，未压缩的原料就会持续挤占上下文。
      priority: job.type === 'semantic-continuation' ? 2 : job.type === 'card-maintenance' ? 1 : 0 };
  }

  claimNext(prepare) {
    const index = this._index();
    const running = fs.readdirSync(this.runningDir).filter((name) => /^[a-f0-9]{64}\.json$/.test(name));
    if (!running.length) {
      index.sync();
      if (!index.next()) return null;
    }
    // 生产 worker 启动时另持整进程锁。短锁把租约回收和领取的读、增次、改名串在一起。
    let lock;
    try { lock = acquireInstanceLock(path.join(this.directory, 'claim.lock')); }
    catch (error) { if (error.code === runtimeName('instanceLockError')) return null; throw error; }
    try {
      if (running.length) {
        this._recoverExpired(running);
        index.sync();
      }
      return this._claimReady(index, prepare);
    } finally { lock.release(); }
  }

  _claimReady(index, prepare) {
    for (let candidate; (candidate = index.next());) {
      const { name } = candidate;
      const pending = path.join(this.pendingDir, name);
      const running = path.join(this.runningDir, name);
      index.refresh(name);
      if (index.next() !== candidate) continue;
      const job = this._readPending(name);
      if (!job) { index.forget(name); continue; }
      if (Number(job.availableAt || 0) > Date.now()) {
        index.forget(name);
        index.refresh(name);
        continue;
      }
      const resumed = job.relaySettlement?.resumeClaim === true;
      const claimed = { ...job, attempts: Number(job.attempts || 0) + (resumed ? 0 : 1) };
      if (resumed) delete claimed.relaySettlement.resumeClaim;
      // Persist the increment before exposing running. A crash anywhere after
      // this point may over-count an unstarted attempt, but can never reset it
      // to one and bypass the worker's retry ceiling indefinitely.
      prepare?.(claimed);
      const durable = Boolean(claimed.relaySettlement);
      atomicWrite(pending, claimed, durable);
      try { fs.renameSync(pending, running); } catch (error) {
        if (!['ENOENT', 'EEXIST'].includes(error.code)) throw error;
        index.forget(name);
        index.changed(name);
        continue;
      }
      fsyncDir(this.pendingDir, durable);
      fsyncDir(this.runningDir, durable);
      index.forget(name);
      return { ...claimed, _file: running };
    }
    return null;
  }

  complete(job, result) {
    const target = path.join(this.doneDir, `${job.jobId}.json`);
    const finished = { ...job, _file: undefined, completedAt: this.clock(), result };
    this.continuations.record(finished, () => atomicWrite(target, finished));
    this.pendingIndex?.changed(`${job.jobId}.json`);
    try { fs.unlinkSync(job._file); } catch (_) {}
  }

  checkpoint(job, progress, durable = false) {
    const updated = { ...job, progress, checkpointAt: this.clock() };
    atomicWrite(job._file, { ...updated, _file: undefined }, durable);
    Object.assign(job, updated);
  }

  persistRelaySettlement(job) {
    atomicWrite(job._file, { ...job, _file: undefined }, true);
  }

  releaseRelaySettlement(job, { error, availableAt }) {
    const name = `${job.jobId}.json`;
    const target = path.join(this.pendingDir, name);
    this.persistRelaySettlement({ ...job, availableAt,
      relaySettlement: { ...job.relaySettlement, resumeClaim: true },
      ...(error ? { lastErrorCode: error.code || null, lastError: diagnosticError(error) } : {}),
    });
    fs.renameSync(job._file, target);
    try {
      fsyncDir(this.pendingDir, true);
      fsyncDir(this.runningDir, true);
    } catch (error) {
      try {
        fs.renameSync(target, job._file);
        fsyncDir(this.runningDir, true);
        fsyncDir(this.pendingDir, true);
      } catch (restoreError) { error.restoreError = restoreError; }
      throw error;
    } finally {
      this.pendingIndex?.changed(name);
    }
  }

  persistCardWriterResume(job, cardWriterResume) {
    atomicWrite(job._file, { ...job, cardWriterResume, _file: undefined }, true);
  }

  registerCardWriterRelay(directory) {
    if (this.cardWriterRelays.has(directory)) return;
    // 登记先于中继临时文件落盘，启动时只扫描本队列确实使用过的目录。
    atomicWrite(path.join(this.runningDir, relayRegistrationName(directory)), { directory }, true);
    this.cardWriterRelays.add(directory);
  }

  registeredCardWriterRelays() {
    for (const name of fs.readdirSync(this.runningDir).filter(name => /^\.card-writer-relay-[a-f0-9]{32}\.registry$/.test(name))) {
      const { directory } = JSON.parse(fs.readFileSync(path.join(this.runningDir, name), 'utf8'));
      if (typeof directory !== 'string' || !path.isAbsolute(directory) || relayRegistrationName(directory) !== name) {
        throw new Error('文件中继目录登记无效');
      }
      this.cardWriterRelays.add(directory);
    }
    return [...this.cardWriterRelays];
  }

  yield(job, availableAt = Date.now()) {
    // Commit progress in running first; a crash before rename recovers that stage.
    const updated = { ...job, attempts: 0, availableAt, yieldedAt: this.clock(),
      lastError: null, lastErrorCode: null };
    atomicWrite(job._file, { ...updated, _file: undefined });
    fs.renameSync(job._file, path.join(this.pendingDir, `${job.jobId}.json`));
    this.pendingIndex?.changed(`${job.jobId}.json`);
    fsyncDir(this.pendingDir);
    fsyncDir(this.runningDir);
  }

  releaseInterrupted(job, cardWriterResume) {
    // 归还本次领取增加的次数，保留之前的失败和已落盘的进度。
    const updated = { ...job, attempts: Math.max(0, job.attempts - 1),
      ...(cardWriterResume && Object.keys(cardWriterResume).length ? { cardWriterResume } : {}),
      _file: undefined };
    atomicWrite(job._file, updated);
    const name = `${job.jobId}.json`;
    fs.renameSync(job._file, path.join(this.pendingDir, name));
    this.pendingIndex?.changed(name);
    fsyncDir(this.pendingDir);
    fsyncDir(this.runningDir);
  }

  retry(job, error) {
    const target = path.join(this.pendingDir, `${job.jobId}.json`);
    atomicWrite(target, {
      ...job,
      _file: undefined,
      attempts: error?.code === 'HELPER_QUOTA_WAIT'
        ? Math.max(0, Number(job.attempts || 1) - 1)
        : Number(job.attempts || 1),
      lastErrorCode: error?.code || null,
      availableAt: Number(error?.retryAt) || (
        Date.now() + Math.min(30 * 60 * 1000, 30_000 * (2 ** Math.min(6, Number(job.attempts || 1) - 1)))
      ),
      lastError: diagnosticError(error),
      lastFailedAt: this.clock(),
    });
    this.pendingIndex?.changed(`${job.jobId}.json`);
    try { fs.unlinkSync(job._file); } catch (_) {}
  }

  fail(job, error) {
    const target = path.join(this.failedDir, `${job.jobId}.json`);
    this.continuations.record(null, () => atomicWrite(target, {
      ...job,
      _file: undefined,
      failedAt: this.clock(),
      error: diagnosticError(error),
    }, Boolean(job.relaySettlement)));
    this.pendingIndex?.changed(`${job.jobId}.json`);
    try { fs.unlinkSync(job._file); } catch (_) {}
  }
}

module.exports = { MemoryWorkerQueue, atomicWrite, stableJobId };

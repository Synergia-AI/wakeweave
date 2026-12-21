// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../contracts/diagnostic-error.cjs');

const fs = require('node:fs');
const path = require('node:path');
const { fsyncDirectoryFor } = require('./history-transcript-io.js');

class ActiveHistoryStore {
  constructor(options) {
    this.options = options;
    this._writeChain = Promise.resolve();
    // Fast state mutations and slow fold inference are deliberately separate.
    // Every state mutation reloads the latest file inside this chain, so a fold
    // completed minutes later cannot overwrite turns appended in the meantime.
    this._stateChain = Promise.resolve();
    this._corruptArchive = null;
  }

  get pendingState() { return this._stateChain; }
  get pendingWrite() { return this._writeChain; }

  _mutateState(mutator) {
    this._stateChain = this._stateChain.catch(() => {}).then(async () => {
      await this._writeChain.catch(() => {});
      const release = await this._acquireStateLock();
      try {
        const data = this._load();
        const outcome = mutator(data) || {};
        if (outcome.save !== false) this._saveSync(data);
        return outcome.value;
      } finally {
        release();
      }
    });
    return this._stateChain;
  }

  async _acquireStateLock() {
    const STATE_LOCK_ORPHAN_GRACE_MS = 5000;
    const token = require('node:crypto').randomBytes(12).toString('hex');
    const startedAt = Date.now();
    while (true) {
      try {
        await fs.promises.mkdir(this.options.stateLockDir, { mode: 0o700 });
        try {
          fs.writeFileSync(
            path.join(this.options.stateLockDir, 'owner.json'),
            JSON.stringify({ pid: process.pid, token, acquiredAt: new Date().toISOString() }),
            { encoding: 'utf8', mode: 0o600 },
          );
        } catch (writeError) {
          try { fs.rmdirSync(this.options.stateLockDir); } catch (_) {}
          throw writeError;
        }
        return () => {
          try {
            const current = JSON.parse(fs.readFileSync(path.join(this.options.stateLockDir, 'owner.json'), 'utf8'));
            if (current?.token !== token) return;
          } catch (_) { return; }
          try { fs.unlinkSync(path.join(this.options.stateLockDir, 'owner.json')); } catch (_) {}
          try { fs.rmdirSync(this.options.stateLockDir); } catch (_) {}
        };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        try {
          const stat = fs.statSync(this.options.stateLockDir);
          let ownerIsGone = false;
          let ownerUnreadable = false;
          try {
            const owner = JSON.parse(fs.readFileSync(path.join(this.options.stateLockDir, 'owner.json'), 'utf8'));
            const ownerPid = Number(owner?.pid || 0);
            if (ownerPid <= 0) ownerUnreadable = true;
            else if (ownerPid !== process.pid) {
              try { process.kill(ownerPid, 0); } catch (ownerError) {
                if (ownerError.code === 'ESRCH') ownerIsGone = true;
              }
            }
          } catch (_) { ownerUnreadable = true; }
          // 目录在、owner.json 没有或读不出，是持锁者在 mkdir 和写 owner.json 之间、或释放到一半时被硬杀留下的孤儿锁。
          // 原来要等满 15 分钟，其间每次写历史 30 秒后失败、群批成批进死信；过了几秒宽限期（活人从建目录到写完 owner.json 是同一瞬间）就回收。
          const orphaned = ownerUnreadable && Date.now() - stat.mtimeMs > STATE_LOCK_ORPHAN_GRACE_MS;
          if (ownerIsGone || orphaned || Date.now() - stat.mtimeMs > 15 * 60 * 1000) {
            if (this._reclaimStaleStateLock(stat)) continue;
          }
        } catch (statError) {
          if (statError.code === 'ENOENT') continue;
        }
        if (Date.now() - startedAt > 30_000) {
          const timeout = new Error(`history state lock 等待超时：${this.options.stateLockDir}`);
          timeout.code = 'HISTORY_STATE_LOCK_TIMEOUT';
          throw timeout;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  }

  // 回收要排队。原来两个等待者同时判「持有者已死」时，后到的会把先到的刚建好的新锁删掉，变成两人同时持锁。
  // 现在先拿一把旁边的 .reclaim 小锁，拿到后再看一眼锁目录还是不是刚才判死的那一个（inode 和 mtime 都没变），是才删。
  // 返回 true＝锁目录已经不在了，可以马上重试；false＝别人在回收或锁已经换了持有者，照常等。
  _reclaimStaleStateLock(observed) {
    const STATE_LOCK_RECLAIM_STALE_MS = 60 * 1000;
    const reclaimDir = `${this.options.stateLockDir}.reclaim`;
    try {
      fs.mkdirSync(reclaimDir, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // 回收者自己在这几行里被硬杀，留下的 .reclaim 也不能永远挡路。
      try {
        if (Date.now() - fs.statSync(reclaimDir).mtimeMs > STATE_LOCK_RECLAIM_STALE_MS) fs.rmdirSync(reclaimDir);
      } catch (_) {}
      return false;
    }
    try {
      let current;
      try {
        current = fs.statSync(this.options.stateLockDir);
      } catch (statError) {
        if (statError.code === 'ENOENT') return true;
        throw statError;
      }
      if (current.ino !== observed.ino || current.mtimeMs !== observed.mtimeMs) return false;
      try { fs.unlinkSync(path.join(this.options.stateLockDir, 'owner.json')); } catch (_) {}
      try { fs.rmdirSync(this.options.stateLockDir); } catch (_) {}
      return true;
    } finally {
      try { fs.rmdirSync(reclaimDir); } catch (_) {}
    }
  }

  // 数据结构从单一累积 summary 字符串迁移为 summaryHistory[]（每
  // 项 {text, at, roundCount} 独立成篇，不再互相融合）。旧文件里只有字符串
  // summary 字段——原地包一层数组读回来，不强制迁移落盘（下次 _save 时自然
  // 换成新结构），读旧数据不丢内容。
  _normalizeLoaded(parsed) {
    if (Array.isArray(parsed.summaryHistory)) return parsed;
    const legacy = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
    return {
      ...parsed,
      summaryHistory: legacy ? [{ text: legacy, at: null, roundCount: null }] : [],
    };
  }

  _load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.options.historyFile, 'utf8'));
      const hasLegacySummary = typeof parsed?.summary === 'string';
      if (!parsed || !Array.isArray(parsed.rounds) || (!hasLegacySummary && !Array.isArray(parsed.summaryHistory))) {
        throw new Error('历史文件结构不合法（需要 rounds[] + summaryHistory[]（或旧版 summary string））');
      }
      return this._normalizeLoaded(parsed);
    } catch (error) {
      if (error.code === 'ENOENT') return { rounds: [], summaryHistory: [] };
      if (!this._corruptArchive && fs.existsSync(this.options.historyFile)) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        this._corruptArchive = `${this.options.historyFile}.corrupt-${stamp}`;
        try {
          fs.copyFileSync(this.options.historyFile, this._corruptArchive);
          fs.chmodSync(this._corruptArchive, 0o600);
        } catch (_) { this._corruptArchive = '（备份失败）'; }
      }
      const failure = new Error(`历史文件损坏，已停止覆盖原文件：${diagnosticError(error)}；快照=${this._corruptArchive || '无'}`);
      failure.code = 'HISTORY_CORRUPT';
      throw failure;
    }
  }

  _saveSync(data) {
    // atomic：写 .tmp -> chmod -> rename
    fs.mkdirSync(path.dirname(this.options.historyFile), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.dirname(this.options.historyFile), 0o700);
    const tmpFile = `${this.options.historyFile}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmpFile, 0o600);
    const fd = fs.openSync(tmpFile, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmpFile, this.options.historyFile);
    fs.chmodSync(this.options.historyFile, 0o600);
    fsyncDirectoryFor(this.options.historyFile);
  }

  _save(data) {
    this._writeChain = this._writeChain.catch(() => {}).then(() => this._saveSync(data));
    return this._writeChain;
  }

  getData() {
    return this._load();
  }
}

module.exports = {
  ActiveHistoryStore,
};

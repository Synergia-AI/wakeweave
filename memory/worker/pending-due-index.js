// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const owned = /^[a-f0-9]{64}\.json$/;
const byDue = (a, b) => a.availableAt - b.availableAt || a.name.localeCompare(b.name);
const byRank = (a, b) => a.priority - b.priority || a.mtime - b.mtime || a.name.localeCompare(b.name);

// 降序存放，领取和到期晋级都从尾部取。冷启动统一排序，单项变化二分定位。
function position(rows, entry, compare) {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (compare(rows[mid], entry) > 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function stamp(stat) {
  return stat ? [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join('/') : null;
}

class PendingDueIndex {
  constructor({ pendingDir, doneDir, failedDir, load }) {
    this.pendingDir = pendingDir;
    this.directories = [pendingDir, doneDir, failedDir];
    this.load = load;
    this.entries = new Map();
    this.ready = [];
    this.delayed = [];
    this.dirty = new Set();
    this.checkAgain = new Set();
    this.stamps = [];
    this.watchers = [];
  }

  watch(wake) {
    this.stopWatching();
    // 通知只给出变化的名字。目录重建、无名通知、监听不可用时由轮询重新核对。
    for (const dir of this.directories) {
      try {
        const watcher = fs.watch(dir, { persistent: false }, (_, name) => {
          if (!name) { this.stamps = []; wake(); }
          else if (owned.test(name)) this.changed(name);
        });
        watcher.on('error', () => { this.stopWatching(); wake(); });
        this.watchers.push(watcher);
      } catch {
        this.stopWatching();
        break;
      }
    }
    this.wake = wake;
  }

  stopWatching() {
    for (const watcher of this.watchers) watcher.close();
    this.watchers.length = 0;
    this.wake = null;
  }

  changed(name) {
    this.dirty.add(name);
    this.wake?.();
  }

  retryCleanup(name) {
    this.checkAgain.add(name);
  }

  forget(name) {
    const row = this.entries.get(name);
    if (!row) return;
    const [rows, compare] = row.waiting ? [this.delayed, byDue] : [this.ready, byRank];
    rows.splice(position(rows, row, compare), 1);
    this.entries.delete(name);
  }

  refresh(name, { cold = false, checkTerminal = true } = {}) {
    const file = path.join(this.pendingDir, name);
    const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat) { this.forget(name); return; }
    const identity = stamp(stat);
    const unchanged = this.entries.get(name)?.identity === identity;
    if (unchanged && !checkTerminal) return;
    const row = this.load(name, stat, unchanged);
    if (row === undefined) return; // 原件未变，终态也未覆盖它。
    this.forget(name);
    if (!row) return;
    row.identity = identity;
    row.waiting = row.availableAt > Date.now();
    this.entries.set(name, row);
    const [rows, compare] = row.waiting ? [this.delayed, byDue] : [this.ready, byRank];
    if (cold) rows.push(row);
    else rows.splice(position(rows, row, compare), 0, row);
  }

  sync() {
    const stamps = this.directories.map(dir =>
      stamp(fs.statSync(dir, { bigint: true, throwIfNoEntry: dir === this.pendingDir })));
    const cold = this.stamps.length === 0 && this.entries.size === 0;
    const pendingChanged = stamps[0] !== this.stamps[0];
    const terminalChanged = stamps[1] !== this.stamps[1] || stamps[2] !== this.stamps[2];
    // 原子放入新文件即改变目录。即使与本地写入同拍、通知合并或尚未送达，
    // 仍从目录补齐成员差集。已有名字在收到通知时单验，无法定位时比对文件身份。
    if (pendingChanged) {
      const names = new Set(fs.readdirSync(this.pendingDir).filter(name => owned.test(name)));
      for (const name of this.entries.keys()) {
        if (!names.has(name)) this.forget(name);
      }
      // 新名字和同名原子替换可能在同一拍出现。通知可能合并，不能只信成员差集。
      for (const name of names) this.dirty.add(name);
    }
    if (terminalChanged) {
      for (const name of this.entries.keys()) this.dirty.add(name);
    }
    // 无通知的原地覆写不会改变目录时间。每拍轮查一个已有原件，限定补查成本。
    if (!this.cursor) this.cursor = this.entries.keys();
    const audit = this.cursor.next();
    if (audit.done) this.cursor = null;
    else if (!this.dirty.has(audit.value)) this.refresh(audit.value, { checkTerminal: false });

    try {
      for (const name of this.dirty) this.refresh(name, { cold, checkTerminal: terminalChanged || !pendingChanged });
    } finally {
      if (cold) {
        this.ready.sort((a, b) => byRank(b, a));
        this.delayed.sort((a, b) => byDue(b, a));
      }
    }
    this.dirty = this.checkAgain;
    this.checkAgain = new Set();
    this.stamps = stamps;
  }

  next() {
    const now = Date.now();
    while (this.delayed.length && this.delayed.at(-1).availableAt <= now) {
      const row = this.delayed.pop();
      row.waiting = false;
      this.ready.splice(position(this.ready, row, byRank), 0, row);
    }
    return this.ready.at(-1);
  }
}

module.exports = { PendingDueIndex };

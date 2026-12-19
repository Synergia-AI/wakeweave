// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');

const {
  ensurePrivateDirectory,
  fsyncDirectory,
} = require('./semantic-journal-io.js');

const LOCK_TIMEOUT_MS = 3000;
const LOCK_ORPHAN_GRACE_MS = 2000;
const LOCK_HARD_EXPIRE_MS = 5 * 60 * 1000;
const RECLAIM_STALE_MS = 60_000;

function waitSync(milliseconds) {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(signal, 0, 0, milliseconds);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM 表示进程存活但跨属主，不可误判为已死。
    return error?.code !== 'ESRCH';
  }
}

function reclaimWithGuard(lockPath, observed) {
  const reclaimDir = `${lockPath}.reclaim`;
  try {
    fs.mkdirSync(reclaimDir, { mode: 0o700 });
  } catch (error) {
    if (error?.code === 'EEXIST') {
      try {
        if (Date.now() - fs.statSync(reclaimDir).mtimeMs > RECLAIM_STALE_MS) fs.rmdirSync(reclaimDir);
      } catch (_) {}
    }
    return;
  }
  try {
    const current = fs.statSync(lockPath);
    if (current.ino === observed.ino && current.mtimeMs === observed.mtimeMs) {
      fs.unlinkSync(lockPath);
    }
  } catch (_) {}
  finally {
    try { fs.rmdirSync(reclaimDir); } catch (_) {}
  }
}

function releaseStaleLock(lockPath) {
  let stat;
  try {
    stat = fs.statSync(lockPath);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  let owner = null;
  let unreadable = false;
  try { owner = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch (_) { unreadable = true; }
  const ageMs = Date.now() - stat.mtimeMs;
  const ownerPid = Number(owner?.pid || 0);
  const deadOwner = ownerPid > 0 && ownerPid !== process.pid && !pidAlive(ownerPid);
  const orphan = (unreadable || ownerPid <= 0) && ageMs >= LOCK_ORPHAN_GRACE_MS;
  if (deadOwner || orphan || ageMs >= LOCK_HARD_EXPIRE_MS) {
    reclaimWithGuard(lockPath, stat);
  }
}

function withStoreLock({ directory, lockPath, timeoutMs, clock }, operation) {
  ensurePrivateDirectory(directory);
  const deadline = Date.now() + timeoutMs;
  const token = crypto.randomBytes(12).toString('hex');
  let fd;
  while (fd === undefined) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: clock() }), 'utf8');
        fs.fsyncSync(fd);
      } catch (writeError) {
        try { fs.closeSync(fd); } catch (_) {}
        fd = undefined;
        try { fs.unlinkSync(lockPath); } catch (_) {}
        throw writeError;
      }
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      releaseStaleLock(lockPath);
      if (Date.now() >= deadline) {
        const locked = new Error('semantic memory store 写入锁超时');
        locked.code = 'SEMANTIC_MEMORY_LOCK_TIMEOUT';
        throw locked;
      }
      waitSync(20);
    }
  }
  try {
    return operation();
  } finally {
    let lockIno = null;
    if (fd !== undefined) {
      try { lockIno = fs.fstatSync(fd).ino; } catch (_) {}
      fs.closeSync(fd);
    }
    // 释放前同时核对 inode 与锁令牌归属，避免超期被抢锁后误删新持有者的锁。
    try {
      const currentStat = fs.statSync(lockPath);
      const currentOwner = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if ((lockIno === null || currentStat.ino === lockIno) && currentOwner?.token === token) {
        fs.unlinkSync(lockPath);
      }
    } catch (error) {
      if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    fsyncDirectory(directory);
  }
}

module.exports = {
  LOCK_TIMEOUT_MS,
  withStoreLock,
};

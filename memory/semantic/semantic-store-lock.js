// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');

const {
  ensurePrivateDirectory,
  fsyncDirectory,
} = require('./semantic-journal-io.js');

const LOCK_TIMEOUT_MS = 3000;
const LOCK_STALE_MS = 120_000;
const LOCK_HARD_EXPIRE_MS = 5 * 60 * 1000;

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
    return error?.code !== 'ESRCH' && error?.code !== 'EPERM';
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
  try { owner = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch (_) {}
  const ageMs = Date.now() - stat.mtimeMs;
  if (ageMs < LOCK_STALE_MS) return;
  if (ageMs < LOCK_HARD_EXPIRE_MS && pidAlive(Number(owner?.pid))) return;
  try { fs.unlinkSync(lockPath); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function withStoreLock({ directory, lockPath, timeoutMs, clock }, operation) {
  ensurePrivateDirectory(directory);
  const deadline = Date.now() + timeoutMs;
  let fd;
  while (fd === undefined) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: clock() }), 'utf8');
      fs.fsyncSync(fd);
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
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(lockPath); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    fsyncDirectory(directory);
  }
}

module.exports = {
  LOCK_TIMEOUT_MS,
  withStoreLock,
};

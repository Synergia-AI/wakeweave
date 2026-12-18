// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ensurePrivateDirectory } = require('./compile-journal-io');

const LOCK_STALE_MS = 2 * 60 * 1000;

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function waitSync(milliseconds) {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(signal, 0, 0, milliseconds);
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
  try { owner = JSON.parse(fs.readFileSync(path.join(lockPath, 'owner.json'), 'utf8')); } catch (_) {}
  if (Date.now() - stat.mtimeMs < LOCK_STALE_MS || pidAlive(Number(owner?.pid))) return;
  try { fs.unlinkSync(path.join(lockPath, 'owner.json')); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  try { fs.rmdirSync(lockPath); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function withJournalLock(filePath, operation, { timeoutMs = 3000 } = {}) {
  const lockPath = `${filePath}.rotation-lock`;
  ensurePrivateDirectory(path.dirname(filePath));
  const deadline = Date.now() + Math.max(1, Number(timeoutMs) || 3000);
  while (true) {
    try {
      fs.mkdirSync(lockPath, { mode: 0o700 });
      fs.writeFileSync(
        path.join(lockPath, 'owner.json'),
        `${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      releaseStaleLock(lockPath);
      if (Date.now() >= deadline) {
        const failure = new Error(`compile manifest rotation lock 超时：${lockPath}`);
        failure.code = 'COMPILE_MANIFEST_LOCK_TIMEOUT';
        throw failure;
      }
      waitSync(20);
    }
  }
  try {
    return operation();
  } finally {
    try { fs.unlinkSync(path.join(lockPath, 'owner.json')); } catch (_) {}
    try { fs.rmdirSync(lockPath); } catch (_) {}
  }
}

module.exports = { withJournalLock };

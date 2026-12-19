// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../contracts/runtime-identity.cjs');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');

// 校时可能让推算的进程启动时间偏晚。留 5 秒余量，避免小幅校时导致双开引擎。
const LOCK_CLOCK_TOLERANCE_MS = 5_000;

// EPERM 表示该 PID 属于别的用户。锁文件住在只有本服务用户
// 能写的目录里，真正的本实例一定和我们同一个用户，kill(pid,0) 会成功；所以 EPERM
// 只可能是断电/SIGKILL 后残留的 PID 被别的用户（常见是 root 进程）复用了。以前把它
// 当「还活着」，服务就永远起不来、被 systemd 不停重拉。
function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH' && error.code !== 'EPERM'; }
}

const bootPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu;

function linuxIdentity(pid) {
  if (process.platform !== 'linux') return null;
  try {
    const boot_id = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // comm 可能包含空格和右括号。最后一个右括号后从第 3 列起算，滴答保留十进制原文。
    const end = stat.lastIndexOf(')');
    const startTicks = stat.slice(end + 2).split(' ')[19]?.trim();
    if (end < 0 || stat[end + 1] !== ' ' || !bootPattern.test(boot_id) || !/^\d+$/u.test(startTicks)) return null;
    return { boot_id, startTicks };
  } catch { return null; }
}

function ownerRecord(pid) {
  const identity = linuxIdentity(pid === process.pid ? 'self' : pid);
  return identity ? JSON.stringify({ pid, ...identity }) : String(pid);
}

function parseOwner(text) {
  const owner = text.startsWith('{') ? JSON.parse(text) : { pid: Number(text) };
  if (!Number.isInteger(owner.pid) || owner.pid < 1) throw new Error('Instance lock has no valid owner PID');
  if (text.startsWith('{') && (!bootPattern.test(owner.boot_id)
    || typeof owner.startTicks !== 'string' || !/^\d+$/u.test(owner.startTicks))) {
    throw new Error('实例锁启动身份无效');
  }
  return owner;
}

// 新锁只比内核身份。临时看不到 procfs 时，不能用校时后的时间推翻已有的活 PID。
function processAliveAtLock(pid, { boot_id, startTicks, mtimeMs }) {
  if (!processAlive(pid)) return false;
  if (boot_id) {
    const current = linuxIdentity(pid);
    return !current || (current.boot_id === boot_id && current.startTicks === startTicks);
  }
  // Linux 数字锁没有可核对的滴答，墙钟跳变与 PID 复用无法区分。
  if (process.platform === 'linux') return true;
  // 其他平台沿用原启动时间判定。
  const { execFileSync } = require('node:child_process');
  const options = { encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'],
    env: { LC_ALL: 'C', TZ: 'UTC' } };
  let started;
  try {
    const stamp = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], options).trim();
    started = Date.parse(stamp + ' UTC');
  } catch { return true; }
  return !(started > mtimeMs + LOCK_CLOCK_TOLERANCE_MS);
}
function readOwner(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    const owner = parseOwner(fs.readFileSync(fd, 'utf8').trim());
    return { ...owner, dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs };
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
function sameFile(a, b) { return a && b && a.dev === b.dev && a.ino === b.ino; }
function locked(message) { const error = new Error(message); error.code = runtimeName('instanceLockError'); return error; }

// Keep the published inode alive until release. Otherwise unlink + recreate may
// immediately reuse the same dev/ino for a different lock carrying the same PID.
function pinCandidate(candidate) {
  const fd = fs.openSync(candidate, 'r');
  try {
    return { identity: fs.fstatSync(fd), close: () => fs.closeSync(fd) };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

// 重折工具也要识别新旧两种引擎锁，避免误把运行中的历史文件交给第二个写者。
function liveInstancePid(filePath) {
  const owner = readOwner(filePath);
  return owner && processAlive(owner.pid) ? owner.pid : null;
}

function guardAlive(owner) {
  return owner.boot_id ? processAliveAtLock(owner.pid, owner) : processAlive(owner.pid);
}

// 同一份完整记录用硬链接发布。回收者若在清除残留时再崩溃，下一层也按同一规则恢复。
// 仅在已有死回收者时竞争下一层，避免两人同时判死后，后者删掉前者刚取得的回收锁。
function withGuard(candidate, reclaim, run, depth = 0) {
  const file = depth ? `${reclaim}.${depth}` : reclaim;
  try { fs.linkSync(candidate, file); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const previous = readOwner(file);
    if (previous && guardAlive(previous)) throw locked(`锁回收正在进行 pid=${previous.pid}`);
    if (previous) {
      withGuard(candidate, reclaim, () => {
        const current = readOwner(file);
        if (!current) return;
        if (!sameFile(previous, current) || guardAlive(current)) throw locked(`锁回收者已变更：${file}`);
        fs.unlinkSync(file);
      }, depth + 1);
    }
    try { fs.linkSync(candidate, file); }
    catch (retry) {
      if (retry.code === 'EEXIST') throw locked(`锁回收正在进行：${file}`);
      throw retry;
    }
  }
  try { run(); }
  finally { fs.unlinkSync(file); }
}

function reclaimStale(filePath, pid, isAlive) {
  const candidate = `${filePath}.candidate-${pid}-${randomUUID()}`;
  fs.writeFileSync(candidate, ownerRecord(pid), { flag: 'wx', mode: 0o600, flush: true });
  try {
    withGuard(candidate, `${filePath}.reclaim`, () => {
      const current = readOwner(filePath);
      if (current && isAlive(current.pid, current)) throw locked(`已有实例占用 pid=${current.pid}`);
      if (current) fs.unlinkSync(filePath);
    });
  } finally { fs.unlinkSync(candidate); }
}

function acquireFilesystemLock(filePath, { pid, isAlive }) {
  // Fully publish the PID by link(), not an empty wx file visible before write.
  const candidate = `${filePath}.candidate-${pid}-${randomUUID()}`;
  // 桥、队列等主锁仍供外部按数字读取，只有要求核验启动时间的长驻进程写启动身份。
  const record = isAlive === processAliveAtLock ? ownerRecord(pid) : String(pid);
  fs.writeFileSync(candidate, record, { flag: 'wx', mode: 0o600, flush: true });
  let pinned;
  try {
    pinned = pinCandidate(candidate);
    for (;;) {
      try { fs.linkSync(candidate, filePath); break; }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      const previous = readOwner(filePath);
      if (!previous) continue;
      if (isAlive(previous.pid, previous)) throw locked(`已有实例占用 pid=${previous.pid}`);
      reclaimStale(filePath, pid, isAlive);
    }
    fs.unlinkSync(candidate);
  } catch (error) {
    try { fs.unlinkSync(candidate); }
    catch (cleanupError) { if (cleanupError.code !== 'ENOENT') error.cleanupError = cleanupError; }
    pinned?.close();
    throw error;
  }
  let released = false;
  return {
    release() {
      if (released) return false;
      try {
        const current = readOwner(filePath);
        if (!sameFile(pinned.identity, current) || current.pid !== pid) return false;
        fs.unlinkSync(filePath);
        return true;
      } finally {
        released = true;
        pinned.close();
      }
    },
  };
}

function acquireDarwinLock(filePath, { pid, isAlive }) {
  // Darwin SDK sys/fcntl.h: O_EXLOCK=0x20. Node does not export this flag.
  // Never unlink this inode: replacing it would create a second lock domain.
  // O_NONBLOCK makes contention fail immediately instead of blocking Node.
  let fd;
  try {
    fd = fs.openSync(`${filePath}.kernel`, fs.constants.O_CREAT | fs.constants.O_RDWR
      | fs.constants.O_NONBLOCK | 0x20, 0o600);
  } catch (error) {
    if (error.code === 'EAGAIN' || error.code === 'EWOULDBLOCK') throw locked('已有实例持有内核锁');
    throw error;
  }
  const candidate = `${filePath}.candidate-${pid}-${randomUUID()}`;
  let pinned;
  try {
    fs.writeFileSync(candidate, String(pid), { flag: 'wx', mode: 0o600, flush: true });
    pinned = pinCandidate(candidate);
    for (;;) {
      try { fs.linkSync(candidate, filePath); break; }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      const previous = readOwner(filePath);
      if (!previous) continue;
      // Keep the live PID check for an already-running pre-kernel-lock bridge.
      if (isAlive(previous.pid, previous)) throw locked(`已有实例占用 pid=${previous.pid}`);
      fs.unlinkSync(filePath);
    }
    fs.unlinkSync(candidate);
  } catch (error) {
    try { fs.unlinkSync(candidate); } catch (cleanupError) { if (cleanupError.code !== 'ENOENT') error.cleanupError = cleanupError; }
    pinned?.close();
    fs.closeSync(fd);
    throw error;
  }
  let released = false;
  return {
    release() {
      if (released) return false;
      try {
        const current = readOwner(filePath);
        if (!sameFile(pinned.identity, current) || current.pid !== pid) return false;
        fs.unlinkSync(filePath);
        return true;
      } finally {
        released = true;
        try { pinned.close(); } finally { fs.closeSync(fd); }
      }
    },
  };
}

function acquireInstanceLock(filePath, { pid = process.pid, isAlive = processAlive } = {}) {
  // Darwin 继续使用内核锁，其余平台走文件锁。
  return process.platform === 'darwin'
    ? acquireDarwinLock(filePath, { pid, isAlive })
    : acquireFilesystemLock(filePath, { pid, isAlive });
}
module.exports = { acquireInstanceLock, processAliveAtLock, liveInstancePid };

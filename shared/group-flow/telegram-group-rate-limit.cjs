// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FAMILY_GROUP_ID = runtimeName('familyChatId');
const DEFAULT_INTERVAL_MS = 10000;
const DEFAULT_LOCK_STALE_MS = 120000;
const DEFAULT_LOCK_HEARTBEAT_MS = 30000;
const STATE_DIR = path.join(os.homedir(), 'Library', 'Application Support', runtimeName('projectSupportDir'), 'telegram-rate-limit');
const activeLockLeases = new Map();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function statePaths(chatId, stateDir = STATE_DIR) {
  const safeChatId = String(chatId).replace(/[^0-9-]/g, '_');
  const statePath = path.join(stateDir, `${safeChatId}.last-send-at`);
  return { statePath, lockPath: `${statePath}.lock` };
}

// 目录锁带唯一 owner token 与续租心跳：正常的长发送会持续续租，不会因为
// 工作超过 120 秒被误抢；死进程立即回收；事件循环卡死、心跳停止时仍可在
// 120 秒后逃生。抢占通过 rename 将旧目录移出权威路径，旧 owner 的 heartbeat
// 与 finally 都只认自己的 token，因此绝不会续租或删除后来者的新锁。
function legacyOwnerFile(lockPath) {
  return path.join(lockPath, 'owner');
}

function leaseOwnerFile(lockPath, token) {
  return path.join(lockPath, `owner.${token}`);
}

function readLockOwner(lockPath) {
  try {
    const modern = fs.readdirSync(lockPath).find((name) => name.startsWith('owner.'));
    if (modern) {
      const token = modern.slice('owner.'.length);
      return { token, heartbeatPath: path.join(lockPath, modern) };
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
  try {
    const token = String(fs.readFileSync(legacyOwnerFile(lockPath), 'utf8')).trim();
    return { token, heartbeatPath: legacyOwnerFile(lockPath) };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

// 持有者条里的 pid 是否已经不存在。读不到 / 认不出 / 判不准一律按活着处理，
// 再交给租约期限判断。只认 ESRCH；EPERM 和 PID 复用都保守等待。
function isOwnerGone(owner) {
  const match = /^(\d+)-/.exec(String(owner?.token || ''));
  if (!match) return false;
  const pid = Number(match[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
}

function retireLock(lockPath) {
  const retiredPath = `${lockPath}.retired-${process.pid}-${crypto.randomUUID()}`;
  try {
    fs.renameSync(lockPath, retiredPath);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  try { fs.rmSync(retiredPath, { recursive: true, force: true }); } catch { /* 已离开权威锁路径 */ }
  return true;
}

function startLockHeartbeat(lockPath, token, heartbeatMs) {
  if (!(heartbeatMs > 0)) return;
  const heartbeatPath = leaseOwnerFile(lockPath, token);
  const timer = setInterval(() => {
    try {
      const now = new Date();
      fs.utimesSync(heartbeatPath, now, now);
    } catch (error) {
      // 路径已被抢占/清理时，这个旧租约再也不能碰新锁；唯一文件名保证
      // heartbeat 不会误续新持有者的租约。
      if (error.code === 'ENOENT') {
        clearInterval(timer);
        activeLockLeases.delete(token);
      }
    }
  }, heartbeatMs);
  timer.unref?.();
  activeLockLeases.set(token, { timer, heartbeatPath });
}

async function acquireLock(lockPath, options = {}) {
  const staleMs = Math.max(1, Number(options.staleMs || DEFAULT_LOCK_STALE_MS));
  const heartbeatMs = options.heartbeatMs === 0
    ? 0
    : Math.max(1, Number(options.heartbeatMs || Math.min(DEFAULT_LOCK_HEARTBEAT_MS, Math.floor(staleMs / 3))));
  const token = `${process.pid}-${crypto.randomUUID()}`;
  for (;;) {
    try {
      fs.mkdirSync(lockPath);
      try {
        fs.writeFileSync(leaseOwnerFile(lockPath, token), token, {
          encoding: 'utf8', mode: 0o600, flag: 'wx',
        });
      } catch (ownerError) {
        retireLock(lockPath);
        throw ownerError;
      }
      startLockHeartbeat(lockPath, token, heartbeatMs);
      return token;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;

      try {
        const owner = readLockOwner(lockPath);
        if (!owner) {
          // A clean release removes only its unique owner marker. Leaving the
          // empty directory as a tombstone avoids a compare-then-rmdir race in
          // which an old owner could delete a newly-created replacement lock.
          retireLock(lockPath);
          continue;
        }
        if (isOwnerGone(owner)) {
          retireLock(lockPath);
          continue;
        }
        const heartbeatPath = owner?.heartbeatPath || lockPath;
        const ageMs = Date.now() - fs.statSync(heartbeatPath).mtimeMs;
        // 正常长发送定期续租，不再因合法工作超过 120 秒被抢；进程死亡
        // 立即回收，事件循环真卡死/心跳停止仍在原 120 秒后走同一逃生口。
        if (ageMs > staleMs) {
          retireLock(lockPath);
          continue;
        }
      } catch (statError) {
        if (statError.code !== 'ENOENT') throw statError;
      }
      await sleep(25);
    }
  }
}

// 只释放自己那把锁。返回是否真的删掉了。
function releaseLock(lockPath, token) {
  const lease = activeLockLeases.get(token);
  if (lease) {
    clearInterval(lease.timer);
    activeLockLeases.delete(token);
  }
  const current = readLockOwner(lockPath);
  if (!current || current.token !== token) return { released: false, reason: 'stolen' };
  // Never rmdir the authoritative path here. A stale contender may replace the
  // directory between owner comparison and deletion; removing only this
  // token-named marker makes an old release physically unable to delete it.
  fs.rmSync(current.heartbeatPath, { force: true });
  return { released: true };
}

async function sendWithFamilyGroupRateLimit(chatId, send, options = {}) {
  const shouldSend = typeof options.shouldSend === 'function' ? options.shouldSend : null;
  if (String(chatId) !== FAMILY_GROUP_ID) {
    if (shouldSend && !shouldSend()) return { skipped: true };
    return send();
  }

  const intervalMs = Number(options.intervalMs || DEFAULT_INTERVAL_MS);
  const log = typeof options.log === 'function' ? options.log : null;
  const stateDir = options.stateDir || STATE_DIR;
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  const { statePath, lockPath } = statePaths(chatId, stateDir);
  const lockToken = await acquireLock(lockPath);

  try {
    let lastSentAt = 0;
    try {
      lastSentAt = Number(fs.readFileSync(statePath, 'utf8').trim()) || 0;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }

    const waitMs = Math.max(0, lastSentAt + intervalMs - Date.now());
    if (waitMs > 0 && log) log(`${runtimeName('collectiveLabel')} 群发送排队 wait_ms=${waitMs}`);
    if (waitMs > 0) await sleep(waitMs);
    if (shouldSend && !shouldSend()) {
      if (log) log(`${runtimeName('collectiveLabel')} 群发送前复检取消旧回复`);
      return { skipped: true };
    }

    const result = await send();
    // Telegram has already accepted the message. A local rate-limit bookkeeping
    // failure must not turn that success into an upstream failure, otherwise a
    // durable caller will retry and post a duplicate.
    try {
      fs.writeFileSync(statePath, String(Date.now()), {
        encoding: 'utf8',
        mode: 0o600,
      });
      fs.chmodSync(statePath, 0o600);
    } catch (error) {
      if (log) log(`${runtimeName('collectiveLabel')} 群 rate-limit 状态写入失败（消息已发送，不重试）`);
    }
    return result;
  } finally {
    try {
      const outcome = releaseLock(lockPath, lockToken);
      if (!outcome.released && log) {
        // 此时绝不能再删——那会删掉现任持有者的锁，让两个人同时以为自己持锁。
        log(`${runtimeName('collectiveLabel')} 群 rate-limit lock lease 已失效，不删新持有者的锁`);
      }
    } catch (error) {
      // Same post-send rule: lock cleanup is maintenance, not delivery status.
      if (log) log(`${runtimeName('collectiveLabel')} 群 rate-limit lock 清理失败`);
    }
  }
}

module.exports = {
  DEFAULT_INTERVAL_MS,
  FAMILY_GROUP_ID,
  sendWithFamilyGroupRateLimit,
  // 导出供测试：验证续租、死主回收与抢占 fencing。
  acquireLock,
  releaseLock,
};

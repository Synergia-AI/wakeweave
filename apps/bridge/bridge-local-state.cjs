// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');
const fs = require('node:fs');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const { DurableInbox } = require('./bridge-inbox-composition.cjs');
const { acquireInstanceLock } = require('../../core/durable/instance-lock.js');

class StartPositionError extends Error {}

// 旧轮询器只看标记是否存在。新版保留旧件，创建时绝不清空积压。
function startPosition(directory, offset, spool) {
  const marker = path.join(directory, '.drop-pending-done');
  const info = file => fs.lstatSync(file, { throwIfNoEntry: false });
  const previous = info(marker);
  if (previous && !previous.isFile()) {
    throw new StartPositionError('.drop-pending-done 类型异常，请核对原标记、游标与收件账');
  }
  let value = 0;
  try {
    const cursor = info(offset);
    if (cursor) {
      if (!cursor.isFile()) throw new Error();
      const raw = fs.readFileSync(offset, 'utf8').trim();
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error();
      value = Number(raw);
    } else if (previous || info(spool)?.size || info(spool + '.compact-floor.json')) {
      throw new Error();
    } else {
      fs.writeFileSync(offset, '0', { flag: 'wx', mode: 0o600, flush: true });
    }
  } catch {
    throw new StartPositionError('offset.txt 缺失、不可读或格式异常，请核对原游标与收件账');
  }
  if (!previous) {
    fs.writeFileSync(marker, new Date().toISOString(), { flag: 'wx', mode: 0o600, flush: true });
    const fd = fs.openSync(directory, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
  return value;
}

function createBridgeLocalState({ directory, config, TOKEN, PRIVATE_USERS, WORKDIR, startup = false }) {
  const OFFSET_FILE = path.join(directory, 'offset.txt');
  const SESSION_FILE = path.join(directory, runtimeName('sessionFile'));
  const IMAGE_CACHE_DIR = path.join(directory, 'telegram-images');
  const FILE_CACHE_DIR = path.join(directory, 'telegram-files');
  const LOCK_FILE = path.join(directory, '.bridge.lock');
  const SPOOL_FILE = path.join(directory, 'telegram-live.jsonl');
  const DYNAMIC_GROUPS_FILE = path.join(directory, '.dynamic-groups.json');
  const updateStorage = new AsyncLocalStorage();
  // 私聊正文按自然段分段投递；前段已经 ACK 后，后段一次模糊失败不应让用户看着
  // 半句话等通用的五分钟窗口。协议层本来就以 30 秒为未知投递最小退避，且稳定
  // chunk delivery key 会在 replay 时跳过所有已确认段，所以这里只收紧私聊 chunk。
  const PRIVATE_CHUNK_DELIVERY_UNKNOWN_RETRY_AFTER_MS = 30_000;
  // 网络抖动后群聊投递可能落入模糊投递窗。把恢复等待由 300 秒缩到 60 秒，避免整批长时间没有回复。
  // 逐段确认和重放的判定保持一致。
  const GROUP_REPLY_DELIVERY_UNKNOWN_RETRY_AFTER_MS = 60_000;

  function hardenExistingPrivateFiles(filePaths) {
    for (const filePath of filePaths) {
      try { fs.chmodSync(filePath, 0o600); } catch (error) {
        if (error.code !== 'ENOENT') console.error(`[permissions] chmod 600 失败 ${filePath}: ${diagnosticError(error)}`);
      }
    }
  }

  // launchd 创建 stdout/stderr 文件时通常受默认 umask 影响；mode 选项也不会收紧一个
  // 已存在文件。桥一启动就把密钥、日志和 durable state 统一收回当前用户可读写。
  hardenExistingPrivateFiles([
    path.join(directory, '.env'),
    path.join(directory, '.env.openrouter'),
    path.join(directory, 'bridge.log'),
    path.join(directory, 'bridge.err.log'),
    SPOOL_FILE,
    DYNAMIC_GROUPS_FILE,
    path.join(directory, 'group-passive-history.json'),
    path.join(directory, '.delivery-review-snapshot.json'),
    path.join(directory, '.coord-flow-cache.json'),
    path.join(directory, 'telegram-live.jsonl.compact-floor.json'),
  ]);
  // 先拿锁再读取收件账，避免把接管前旧进程追加的回执漏在内存索引之外。
  let instanceLock = startup ? acquireInstanceLock(LOCK_FILE) : null;
  let initialOffset;
  try {
    if (startup) initialOffset = startPosition(directory, OFFSET_FILE, SPOOL_FILE);
    hardenExistingPrivateFiles([OFFSET_FILE, path.join(directory, '.drop-pending-done')]);
  } catch (error) {
    releaseSingleInstanceLock();
    throw error;
  }
  let inbox;
  try {
    inbox = new DurableInbox({
      filePath: SPOOL_FILE,
      log: console.log,
      maxAttempts: Number(config.inboxMaxAttempts || 6),
      retryBaseMs: Number(config.inboxRetryBaseMs || 2000),
      retryMaxMs: Number(config.inboxRetryMaxMs || 300000),
      // 收件账末尾写到一半的半行另存证据、跳过并在下次追加时截掉，桥不再因此起不来或追加不了。
      tornTailRecovery: true,
    });
  } catch (error) {
    releaseSingleInstanceLock();
    throw error;
  }
  if (!TOKEN || !PRIVATE_USERS.size || !WORKDIR) {
    const missing = [!TOKEN && 'BOT_TOKEN', !WORKDIR && 'WORKDIR'].filter(Boolean);
    if (missing.length) console.error(`请在部署根 .env 补齐 ${missing.join('、')} 后重启桥。`);
    if (!PRIVATE_USERS.size) console.error('请在 config.json 的 privateUserIds 填写主人编号。');
    releaseSingleInstanceLock();
    process.exit(1);
  }

  // ---------- 防爆壳：单实例锁 / 入站 spool ----------
  if (startup) require('../../channels/telegram/group/bridge-group-ingress.cjs').recoverPreparedStops(inbox);
  if (startup && inbox.heartbeatPublicationReady && !inbox.heartbeatPublicationUnavailable
      && inbox.heartbeatReceiptRecovery.inFlight.size) {
    const { InboxPublicationStore } = require('../../heartbeat/publication/heartbeat-inbox-publication');
    inbox.heartbeatReceiptRecovery.interruptPrevious(new InboxPublicationStore({ inbox }));
  }
  // One atomic owner for both the poller and its durable journal.
  function acquireSingleInstanceLock() {
    instanceLock ??= acquireInstanceLock(LOCK_FILE);
  }

  function releaseSingleInstanceLock() {
    try { instanceLock?.release(); instanceLock = null; } catch (error) {
      console.error(`[lock] 释放失败：${diagnosticError(error)}`);
    }
  }

  // 限制日志增长，避免未轮转的错误日志长期占用磁盘：
  // 超过上限时只保留尾部 1MB——粗暴但够用，排查看的本来就是最近的日志
  function capLogFile(filePath, maxBytes = 10 * 1024 * 1024) {
    try {
      const { size } = fs.statSync(filePath);
      if (size <= maxBytes) return;
      const keep = 1024 * 1024;
      const fd = fs.openSync(filePath, 'r');
      const buf = Buffer.alloc(keep);
      fs.readSync(fd, buf, 0, keep, size - keep);
      fs.closeSync(fd);
      fs.writeFileSync(filePath, buf);
      fs.chmodSync(filePath, 0o600);
      console.log(`[logcap] ${path.basename(filePath)} 从 ${(size / 1048576).toFixed(1)}MB 截到 1MB`);
    } catch (_) { /* 文件不存在等，无害 */ }
  }

  return { initialOffset, OFFSET_FILE, DYNAMIC_GROUPS_FILE, inbox, updateStorage, IMAGE_CACHE_DIR, FILE_CACHE_DIR,
    SESSION_FILE, GROUP_REPLY_DELIVERY_UNKNOWN_RETRY_AFTER_MS, PRIVATE_CHUNK_DELIVERY_UNKNOWN_RETRY_AFTER_MS,
    acquireSingleInstanceLock, releaseSingleInstanceLock, capLogFile };
}
module.exports = { createBridgeLocalState, StartPositionError };

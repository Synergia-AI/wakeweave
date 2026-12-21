// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// 协调服务的群限速适配器沿用共享限速模块的调用形状：
//   sendWithFamilyGroupRateLimit(chatId, send, { intervalMs, log, shouldSend, ... })
// 同时兼容桥内现有的调用形式：sendWithGroupRateLimit(chatId, send, { rateLimitedGroupIds, ... })。
//
// 语义（与本机版逐条对应）：
//   本机版：目录锁 + owner token + 心跳续租 + 120s 逃生 + 释放围栏      → coord：服务端租约 + token + renew + 同样 120s 逃生 + 围栏
//   本机版：读 last-send-at，等 lastSentAt+interval-now                → coord：acquire 直接返回 waitBeforeSendMs（服务端时钟算的）
//   本机版：send 后写 last-send-at，记账失败只记日志不上抛              → coord：sent(token) 失败只记日志；服务端即使围栏失效也如实记 last_sent_at
//   本机版：acquire 无限等                                             → coord：long-poll 循环无限等（acquireTimeoutMs 可选封顶）
// 断线：onUnavailable = 'local'（缺省）→ 退回本机版（各机各一份额度，**记日志并在返回值标 coordDegraded**）；'fail' → 抛 COORD_UNAVAILABLE 不发。
const localLimiter = require('../telegram-group-rate-limit.cjs');

const DEFAULT_INTERVAL_MS = localLimiter.DEFAULT_INTERVAL_MS;
const deployment = require('./load-deployment.cjs');
const FAMILY_GROUP_ID = localLimiter.FAMILY_GROUP_ID ?? localLimiter[deployment.sharedGroupIdField];
const sendWithLocalLimit = localLimiter.sendWithFamilyGroupRateLimit ?? localLimiter[deployment.sharedGroupSendMethod];
const DEFAULT_LEASE_MS = 120000;
const POLL_WAIT_MS = 10000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// acquire 已授出但响应超时或断开时，把 requestId 保留给同一调用方
// 对同一个群的下一次发送，服务端认出是同一个请求就把那份租约还回来，不用干等它 120 秒过期。只用一次。
const carriedRequestIds = new Map();
const localActorLanes = new Map();

async function withActorLane(key, fn) {
  const prev = localActorLanes.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((r) => { release = r; });
  const tail = prev.then(() => gate, () => gate);
  localActorLanes.set(key, tail);
  await prev.catch(() => {});
  try { return await fn(); } finally {
    release();
    if (localActorLanes.get(key) === tail) localActorLanes.delete(key);
  }
}

async function sendWithCoordRateLimit(chatId, send, options = {}) {
  const { client, actorId = `${options.principal || client?.principal || 'bridge'}:${process.pid}`, intervalMs = DEFAULT_INTERVAL_MS, leaseMs = DEFAULT_LEASE_MS,
    log = null, shouldSend = null, acquireTimeoutMs = 0, onUnavailable = 'local', localOptions = {} } = options;
  if (!client) throw new Error('sendWithCoordRateLimit needs a coord client');
  const id = String(chatId);
  const carryKey = JSON.stringify([id, actorId]);
  return withActorLane(carryKey, async () => {
    const fallback = async (error) => {
      if (onUnavailable !== 'local') throw error;
      if (log) log(`受限群 rate-limit：coord 不可达（协调操作失败），本次退回本机限速——两机各一份额度，属已知退化`);
      const result = await sendWithLocalLimit(id, send, { intervalMs, log, shouldSend, ...localOptions });
      return result && typeof result === 'object' ? Object.assign(result, { coordDegraded: true }) : result;
    };
    // 1) 拿租约（无限等，与本机版一致；acquireTimeoutMs>0 时封顶）
    let grant;
    const started = Date.now();
    const requestId = carriedRequestIds.get(carryKey) || require('node:crypto').randomUUID();
    carriedRequestIds.delete(carryKey);
    for (;;) {
      let r;
      try { r = await client.rateAcquire(id, { actorId, intervalMs, leaseMs, waitMs: POLL_WAIT_MS, requestId }); }
      catch (error) { if (client.isUnavailable(error)) { carriedRequestIds.set(carryKey, requestId); return fallback(error); } throw error; }
      if (r.status === 'granted') { grant = r; break; }
      if (acquireTimeoutMs > 0 && Date.now() - started > acquireTimeoutMs) { const e = new Error('coord rate-limit acquire timeout'); e.code = 'RATE_ACQUIRE_TIMEOUT'; e.holder = r.holder; throw e; }
      if (log) log(`受限群发送等锁 holder=${r.holder || '?'} retry_ms=${r.retryAfterMs}`);
    }
    const { token } = grant;
    let leaseLost = false;
    let renewInFlight = false;
    const heartbeat = setInterval(async () => {
      if (renewInFlight) return;
      renewInFlight = true;
      try { await client.rateRenew(id, token, leaseMs); }
      catch (error) { if (!client.isUnavailable(error)) { leaseLost = true; if (log) log(`受限群 rate-limit lease 已被抢占`); } }
      finally { renewInFlight = false; }
    }, Math.max(1000, Math.floor(leaseMs / 3)));
    heartbeat.unref?.();
    try {
      if (grant.waitBeforeSendMs > 0 && log) log(`受限群发送排队 wait_ms=${grant.waitBeforeSendMs}`);
      if (grant.waitBeforeSendMs > 0) await sleep(grant.waitBeforeSendMs);
      if (shouldSend && !shouldSend()) { if (log) log('受限群发送前复检取消旧回复'); return { skipped: true }; }
      if (leaseLost && log) log('受限群 rate-limit：租约在等待期间失效，仍按本次已获批的时间点发送（记账会标 fenced）');
      const result = await send();
      try { const s = await client.rateSent(id, token); if (s.fenced && log) log('受限群 rate-limit：sent 记账时租约已不是自己的（fenced），服务端仍如实记了 last_sent_at'); }
      catch (error) { if (log) log(`受限群 rate-limit 状态写入失败（消息已发送，不重试）: 协调操作失败`); }
      return result;
    } finally {
      clearInterval(heartbeat);
      try { const rel = await client.rateRelease(id, token); if (!rel.released && log) log('受限群 rate-limit lock lease 已失效，不删新持有者的锁'); }
      catch (error) { if (log) log(`受限群 rate-limit lock 清理失败: 协调操作失败`); }
    }
  });
}

async function sendWithFamilyGroupRateLimit(chatId, send, options = {}) {
  if (String(chatId) !== FAMILY_GROUP_ID) { if (typeof options.shouldSend === 'function' && !options.shouldSend()) return { skipped: true }; return send(); }
  return sendWithCoordRateLimit(chatId, send, options);
}
async function sendWithGroupRateLimit(chatId, send, options = {}) {
  const limited = new Set((options.rateLimitedGroupIds || [FAMILY_GROUP_ID]).map(String));
  if (!limited.has(String(chatId))) { if (typeof options.shouldSend === 'function' && !options.shouldSend()) return { skipped: true }; return send(); }
  return sendWithCoordRateLimit(chatId, send, options);
}

module.exports = { sendWithFamilyGroupRateLimit, sendWithGroupRateLimit, sendWithCoordRateLimit, DEFAULT_INTERVAL_MS, FAMILY_GROUP_ID, DEFAULT_LEASE_MS,
  [deployment.sharedGroupIdField]: FAMILY_GROUP_ID, [deployment.sharedGroupSendMethod]: sendWithFamilyGroupRateLimit };

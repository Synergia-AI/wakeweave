// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// /flow 群配置 + 回执去重的 coord 版门面。函数名与 shared/group-flow.cjs / group-flow-ack.cjs 对齐，
// 差别只有一处：凡是要过网络的都变成 async（prepare / deliver / recover / readAcknowledgement）。
//
// 读路径（flowLimitFor / readFlow）保持**同步**：桥在热路径里同步调它。做法是本地缓存 + 长轮询：
//   · start() 起一条 GET /v1/flow?after=<revision>&waitMs=25000 的长轮询，服务端一变化立刻返回 → 另一台机器的
// 一次网络往返即可让调用方读到变更，减少各桥读到不同配置的时间。
//   · 缓存落盘到 cacheFile，进程重启、coord 短暂不可达时用最后已知状态并标 stale=true / asOf。
//   · 写路径永远不走缓存：/flow 命令必须到 coord 才算生效；coord 不可达 = 命令失败（fail-closed），不会「本机先生效」。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createFlowStore, parseFlowCommand } = require('../group-flow.cjs');
const { acknowledgementKey } = require('../group-flow-ack.cjs');

function defaultCache() { return path.join(os.homedir(), require('./load-deployment.cjs').clientTokenDir, 'coord-flow-cache.json'); }
const LONG_POLL_MS = 25000;
const DEFAULT_LEASE_MS = 120000;
const flowAlgo = createFlowStore({ flowFile: path.join('/nonexistent', 'coord-flow-facade.json') });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clone = (v) => JSON.parse(JSON.stringify(v));

function createCoordFlow({ client, cacheFile = defaultCache(), log = () => {}, now = Date.now } = {}) {
  if (!client) throw new Error('createCoordFlow needs a coord client');
  let cache = { groups: {}, revision: -1, asOf: 0, stale: true };
  try { const disk = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); if (disk && disk.groups) cache = { ...disk, stale: true }; } catch (_) {}
  let watching = false; let stopped = false; let watchTask = null;
  function persist() {
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true, mode: 0o700 });
      const tmp = `${cacheFile}.tmp-${process.pid}`; fs.writeFileSync(tmp, JSON.stringify(cache), { mode: 0o600 }); fs.renameSync(tmp, cacheFile);
    } catch (error) { log(`[coord-flow] cache persist failed: 协调操作失败`); }
  }
  let generation = 0;
  async function syncSnapshot(after, waitMs) {
    const started = generation;
    let snapshot = await client.flow(after, waitMs);
    if (started !== generation) return;
    if (snapshot.revision < cache.revision) {
      // A late answer and a restored database can both look older. Ask the
      // authority again *after* observing the discrepancy before rebasing.
      const seen = cache;
      snapshot = await client.flow(-1, 0);
      if (seen !== cache || started !== generation) return;
      if (snapshot.revision < cache.revision) generation++;
    }
    cache = { groups: snapshot.groups, revision: snapshot.revision, asOf: now(), stale: false };
    persist();
  }
  async function refresh() { await syncSnapshot(-1, 0); return readFlow(); }
  async function watchLoop() {
    while (!stopped) {
      try { await syncSnapshot(cache.revision, LONG_POLL_MS); }
      catch (error) { cache.stale = true; if (!client.isUnavailable(error)) log(`[coord-flow] watch error 协调操作失败`); await sleep(2000); }
    }
  }
  function start() { if (watching) return; watching = true; stopped = false; watchTask = watchLoop(); }
  function stop() { stopped = true; watching = false; return watchTask; }
  function readFlow() { return { groups: clone(cache.groups), revision: cache.revision, asOf: cache.asOf, stale: cache.stale }; }
  function flowLimitFor(chatId, at = now()) {
    return flowAlgo.applyFlowCommandToState({ groups: cache.groups }, String(chatId), { action: 'status' }, { now: at }).limit;
  }
  // 与旧 API 同名；set/clear 在四座桥里只经 prepareFlowAcknowledgement 走，这里保留 status 与显式 set/clear（需 sourceMessageId）
  async function applyFlowCommand(chatId, command, { sourceMessageId, sourceDate, ttlMs, destinationChatId = chatId } = {}) {
    if (command.action === 'status') { const r = await client.flowLimit(chatId); await syncSnapshot(-1, 0); return { ok: true, action: 'status', limit: r.limit, applied: false }; }
    const r = await client.flowCommand({ sourceChatId: chatId, sourceMessageId, sourceDate, destinationChatId, command, ttlMs });
    await syncSnapshot(-1, 0);
    return r.result;
  }
  return { flowLimitFor, readFlow, refresh, start, stop, applyFlowCommand, parseFlowCommand, cacheFile };
}

function createCoordFlowAcknowledgements({ client, now = Date.now, leaseMs = DEFAULT_LEASE_MS, log = () => {}, flow = null, receiptDir = (flow?.cacheFile || defaultCache()) + '.sent' } = {}) {
  if (!client) throw new Error('createCoordFlowAcknowledgements needs a coord client');
  const deliveries = new Map();
  const logSafely = (l, key, event, error) => { try { (l || log)(`[flow-ack] ${key} ${event}${error ? ` ${/^[A-Z0-9_]+$/.test(error.code || '') ? error.code : 'ERROR'}` : ''}`); } catch (_) {} };

  async function prepareFlowAcknowledgement({ sourceChatId, sourceMessageId, sourceDate, sourceUserId = null, destinationChatId, destinationThreadId = null, command, renderResult, ttlMs } = {}) {
    const r = await client.flowCommand({ sourceChatId, sourceMessageId, sourceDate, sourceUserId, destinationChatId, destinationThreadId, command, ttlMs });
    if (flow) { try { await flow.refresh(); } catch (_) {} }
    if (r.status === 'stale') return { key: null, status: 'stale', result: r.result };
    if (r.status !== 'pending-text') return { key: r.key, status: r.status, text: r.text, result: r.result };
    const text = renderResult(clone(r.result));
    if (typeof text !== 'string' || !text || text.length > 4096) { const e = new Error('FLOW_ACK_INVALID_TEXT'); e.code = 'FLOW_ACK_INVALID_TEXT'; throw e; }
    const t = await client.ackText(r.key, text);
    return { key: r.key, status: t.status, text: t.text, result: r.result };
  }
  function deliveryReceipt(message, job, actorId) {
    if (!message || !Number.isSafeInteger(message.message_id) || message.message_id <= 0 || String(message.chat?.id) !== job.destinationChatId
        || (message.from?.id != null && String(message.from.id) !== actorId) || (job.destinationThreadId != null && message.message_thread_id !== job.destinationThreadId)) {
      const e = new Error('FLOW_ACK_INVALID_RECEIPT'); e.code = 'FLOW_ACK_INVALID_RECEIPT'; throw e;
    }
    return { chatId: job.destinationChatId, messageId: message.message_id, actorId, threadId: message.message_thread_id ?? null, telegramSenderId: message.from?.id == null ? null : String(message.from.id) };
  }
  // Per job, never store message bodies. A locally accepted send can only be reconciled, not sent again.
  const memoryReceipts = new Map();
  const receiptPath = key => path.join(receiptDir, require('node:crypto').createHash('sha256').update(key).digest('hex') + '.json');
  function syncDir() { const fd = fs.openSync(receiptDir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
  function persistSent(record) {
    memoryReceipts.set(record.key, record);
    const file = receiptPath(record.key), tmp = file + '.' + require('node:crypto').randomUUID();
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(record)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file); syncDir();
  }
  function readSent(key) {
    if (memoryReceipts.has(key)) return memoryReceipts.get(key);
    try {
      const r = JSON.parse(fs.readFileSync(receiptPath(key), 'utf8'));
      if (r?.key !== key || !r.token || !(r.receipt?.messageId > 0)) throw Error('invalid local flow receipt');
      return r;
    } catch (e) { if (e.code !== 'ENOENT') throw e; return null; }
  }
  async function settleSent(r, l) {
    const { key, token, receipt } = r;
    if (r.fenced) return { key, receipt, status: 'fenced' };
    try { await client.ackComplete(key, token, receipt); }
    catch (error) {
      if (error.code === 'FENCED') persistSent({ ...r, fenced: true });
      logSafely(l, key, 'receipt-persistence-pending', error);
      return { key, receipt, status: error.code === 'FENCED' ? 'fenced' : 'unrecorded', coordError: error.code };
    }
    try { fs.rmSync(receiptPath(key), { force: true }); syncDir(); memoryReceipts.delete(key); }
    catch (e) { logSafely(l, key, 'receipt-cleanup-error', e); }
    return { key, receipt, status: 'delivered' };
  }
  async function attemptDelivery(key, { actorId, sendOnce, log: l, renderResult = null, reconcileOnly = false, isDraining = () => false }) {
    if (typeof actorId !== 'string' || !actorId || typeof sendOnce !== 'function') { const e = new Error('FLOW_ACK_INVALID_ADAPTER'); e.code = 'FLOW_ACK_INVALID_ADAPTER'; throw e; }
    const saved = readSent(key); if (saved) return settleSent(saved, l);
    if (isDraining()) return { key, status: 'pending' };
    if (reconcileOnly) return { key, status: 'already-reconciled' };
    fs.mkdirSync(receiptDir, {recursive:true, mode:0o700});
    let claim = await client.ackClaim(key, actorId, leaseMs);
    if (claim.status === 'pending-text' && renderResult) { await client.ackText(key, renderResult(clone(claim.result))); claim = await client.ackClaim(key, actorId, leaseMs); }
    if (claim.status !== 'claimed') return { key, status: claim.status, receipt: claim.receipt, nextAttemptAt: claim.nextAttemptAt, holder: claim.holder };
    const { token, job } = claim;
    if (!claim.intentRecorded) return { key, status: 'manual' };
    let receipt;
    try {
      if (isDraining()) throw Object.assign(new Error('正在停机'), { notSent: true });
      const message = await sendOnce(clone(job));
      if (message?.skipped === true && !message.message_id) { const e = new Error('FLOW_ACK_NOT_SENT'); e.code = 'FLOW_ACK_NOT_SENT'; throw e; }
      receipt = deliveryReceipt(message, job, actorId);
    } catch (cause) {
      const error = cause && typeof cause === 'object' ? cause : new Error('FLOW_ACK_SEND_FAILED');
      const status = Number(error.telegramErrorCode || error.status || error.statusCode || error.error_code || 0);
      const retryProven = !(error.deliveryUnknown || error.partialDelivery || error.deliveryOutcome === 'unknown')
        && status < 500 && (error.notSent === true || error.deliveryOutcome === 'not-sent' || error.code === 'FLOW_ACK_NOT_SENT');
      const retryAfterMs = Math.max(0, Number(error.retryAfterMs) || 0, (Number(error.retryAfter || error.parameters?.retry_after) || 0) * 1000);
      try {
        const failed = await client.ackFail(key, token, { retryProven, outcome: retryProven ? 'not-sent' : 'unknown', errorCode: error.code, status, retryAfterMs });
        logSafely(l, key, `核对/${failed.lastOutcome}`, error); return { key, status: failed.status, nextAttemptAt: failed.nextAttemptAt };
      } catch (failError) { logSafely(l, key, 'fail-record-error', failError); return { key, status: 'manual', coordError: failError.code }; }
    }
    // Telegram 已接受这条消息。只重试「把回执写进 coord」这一步，绝不再 sendOnce。
    const r = { key, token, receipt };
    try { persistSent(r); } catch (error) { logSafely(l, key, 'local-receipt-write-failed', error); }
    return settleSent(r, l);
  }
  function deliverFlowAcknowledgement(key, options = {}) {
    if (deliveries.has(key)) return deliveries.get(key);
    const task = Promise.resolve().then(() => attemptDelivery(key, options)).finally(() => deliveries.delete(key));
    deliveries.set(key, task); return task;
  }
  async function recoverPendingFlowAcknowledgements({ actorId, mayDeliver, sendOnce, log: l, renderResult = null, isDraining = () => false } = {}) {
    if (typeof mayDeliver !== 'function') { const e = new Error('FLOW_ACK_MISSING_AUTHORIZATION'); e.code = 'FLOW_ACK_MISSING_AUTHORIZATION'; throw e; }
    const { jobs } = await client.ackRecoverable();
    const keys = new Set();
    // A delivered row disappears from ackRecoverable even when its final HTTP
    // response was lost. Reconcile these local receipts without claiming a job.
    let files = [];
    try { files = fs.readdirSync(receiptDir); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    for (const name of files.filter(n => /^[a-f0-9]{64}\.json$/.test(n))) {
      let r;
      try { r = JSON.parse(fs.readFileSync(path.join(receiptDir, name), 'utf8')); }
      catch (e) { if (e.code === 'ENOENT') continue; logSafely(l, name, 'invalid-local-receipt', e); continue; }
      if (typeof r?.key === 'string' && path.basename(receiptPath(r.key)) === name && r.receipt?.actorId === actorId && !r.fenced) keys.add(r.key);
    }
    const savedKeys = new Set(keys);
    for (const job of jobs) if (await mayDeliver(job)) keys.add(job.key);
    const results = [];
    for (const key of keys) {
      if (isDraining()) break;
      results.push(await deliverFlowAcknowledgement(key, {
        actorId, sendOnce, log: l, renderResult, isDraining, reconcileOnly: savedKeys.has(key),
      }));
    }
    return results;

  }
  const readAcknowledgement = async (key) => { try { return await client.ackGet(key); } catch (error) { if (error.code === 'FLOW_ACK_NOT_FOUND') return null; throw error; } };
  return { prepareFlowAcknowledgement, deliverFlowAcknowledgement, recoverPendingFlowAcknowledgements, readAcknowledgement, acknowledgementKey };
}

module.exports = { createCoordFlow, createCoordFlowAcknowledgements, acknowledgementKey, parseFlowCommand, get DEFAULT_CACHE() { return defaultCache(); } };

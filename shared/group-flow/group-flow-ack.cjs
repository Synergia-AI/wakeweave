// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { createFlowStore, FLOW_FILE } = require('./group-flow.cjs');

// One local promise and one cross-process lock per source/destination identity.
// Neither a lock nor the legacy /tmp marker constitutes a Telegram receipt.
const deliveries = new Map();
const recoveries = new Map();
const clone = (value) => JSON.parse(JSON.stringify(value));
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function fault(code) { const error = new Error(code); error.code = code; return error; }
function logSafely(log, key, event, error) {
  try { log?.(`[flow-ack] ${key} ${event}${error ? ` ${/^[A-Z0-9_]+$/.test(error.code || '') ? error.code : 'ERROR'}` : ''}`); } catch (_) {}
}
function chatId(value) {
  const result = String(value ?? '');
  if (!/^-?[1-9]\d*$/.test(result)) throw fault('FLOW_ACK_INVALID_CHAT');
  return result;
}
function messageId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw fault('FLOW_ACK_INVALID_MESSAGE');
  return id;
}
function userId(value) {
  const id = String(value ?? '');
  if (!/^[1-9]\d*$/.test(id)) throw fault('FLOW_ACK_INVALID_SOURCE_USER');
  return id;
}
function acknowledgementKey(sourceChatId, sourceMessageId, destinationChatId, destinationThreadId = null) {
  return digest(['telegram-flow-ack:v1', chatId(sourceChatId), messageId(sourceMessageId),
    chatId(destinationChatId), destinationThreadId == null ? null : messageId(destinationThreadId)]);
}
function validReceipt(receipt, job) {
  return receipt && String(receipt.chatId) === job.destinationChatId
    && Number.isSafeInteger(receipt.messageId) && receipt.messageId > 0
    && typeof receipt.actorId === 'string' && receipt.actorId.length > 0
    && (job.destinationThreadId == null || receipt.threadId === job.destinationThreadId);
}
function ledger(state) {
  if (state.acknowledgements === undefined) state.acknowledgements = {};
  const records = state.acknowledgements;
  if (!records || typeof records !== 'object' || Array.isArray(records)) throw fault('FLOW_ACK_LEDGER_CORRUPT');
  for (const [key, job] of Object.entries(records)) {
    if (!job || job.version !== 1 || job.key !== key || !['pending', 'sending', 'delivered'].includes(job.status)
        || typeof job.text !== 'string' || !job.text || !job.result || !/^[a-f0-9]{64}$/.test(job.commandDigest || '')
        || !Number.isSafeInteger(job.attempts) || job.attempts < 0 || !Number.isFinite(job.nextAttemptAt)
        || (job.sourceUserId != null && job.sourceUserId !== userId(job.sourceUserId))
        || key !== acknowledgementKey(job.sourceChatId, job.sourceMessageId, job.destinationChatId, job.destinationThreadId)
        || (job.status === 'delivered' && !validReceipt(job.receipt, job))) throw fault('FLOW_ACK_LEDGER_CORRUPT');
  }
  return records;
}

function trySenderLock(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (process.platform === 'darwin') {
    // SDK O_EXLOCK=0x20, verified with Node on Darwin. Stable inode, never unlink.
    // O_NONBLOCK is essential: an async owner must be able to resume its event loop.
    let fd;
    try { fd = fs.openSync(`${file}.kernel`, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NONBLOCK | 0x20, 0o600); }
    catch (error) { if (['EAGAIN', 'EWOULDBLOCK'].includes(error.code)) return null; throw error; }
    return () => fs.closeSync(fd);
  }
  // POSIX filesystem fallback, same unique-owner publish/reclaim protocol as
  // withFileTransaction, but nonblocking and held across await. No lease takeover.
  // PID reuse conservatively waits for that PID to exit; Darwin is the live target.
  const lock = `${file}.lock`;
  const candidate = fs.mkdtempSync(`${file}.candidate-${process.pid}-`);
  const owner = `${process.pid}-${randomUUID()}.owner`;
  fs.writeFileSync(path.join(candidate, owner), '', { mode: 0o600 });
  let acquired = false;
  const release = (dir) => {
    try { fs.unlinkSync(path.join(dir, owner)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    try { fs.rmdirSync(dir); } catch (error) { if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error; }
  };
  try {
    for (let retry = 0; retry < 3; retry++) {
      try { fs.renameSync(candidate, lock); acquired = true; return () => release(lock); }
      catch (error) { if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error; }
      let owners;
      try { owners = fs.readdirSync(lock); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      for (const name of owners) {
        const match = /^(\d+)-[\da-f-]+\.owner$/.exec(name);
        if (!match) continue;
        let dead = false;
        try { process.kill(Number(match[1]), 0); } catch (error) { dead = error.code === 'ESRCH'; }
        if (!dead) continue;
        try {
          fs.unlinkSync(path.join(lock, name));
          try { fs.rmdirSync(lock); } catch (error) { if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error; }
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    }
    return null;
  } finally { if (!acquired) release(candidate); }
}

function createFlowAcknowledgements({ flowFile = FLOW_FILE, now = Date.now, receiptRetryMs = 1000 } = {}) {
  const store = createFlowStore({ flowFile: path.resolve(flowFile) });
  const identity = (key) => `${store.FLOW_FILE}\0${key}`;
  function readAcknowledgement(key) { return clone(ledger(store.readFlow({ strict: true }))[key] || null); }
  function prepareFlowAcknowledgement({ sourceChatId, sourceMessageId, sourceDate, sourceUserId = null, destinationChatId,
    destinationThreadId = null, command, renderResult, ttlMs } = {}) {
    sourceChatId = chatId(sourceChatId); destinationChatId = chatId(destinationChatId);
    sourceMessageId = messageId(sourceMessageId);
    if (sourceUserId != null) sourceUserId = userId(sourceUserId);
    if (destinationThreadId != null) destinationThreadId = messageId(destinationThreadId);
    const key = acknowledgementKey(sourceChatId, sourceMessageId, destinationChatId, destinationThreadId);
    if (!command || !['set', 'clear', 'status'].includes(command.action)) throw fault('FLOW_ACK_INVALID_COMMAND');
    const commandDigest = digest([command.action, command.limit ?? null, command.asked ?? null, Boolean(command.clamped)]);
    return store.withFlowTransaction((state, commit) => {
      const records = ledger(state);
      const existing = records[key];
      if (existing) {
        if (existing.commandDigest !== commandDigest) throw fault('FLOW_ACK_COMMAND_CONFLICT');
        if (existing.sourceUserId != null && sourceUserId != null && existing.sourceUserId !== sourceUserId) {
          throw fault('FLOW_ACK_SOURCE_USER_CONFLICT');
        }
        // A previous attempt may have renamed successfully but failed its fsync.
        // Re-commit the identical plan before handing off the durable update.
        commit();
        const stale = command.action !== 'status' && Number(state.groups[sourceChatId]?.sourceMessageId) > sourceMessageId;
        return { key, status: existing.status, text: existing.text,
          result: { ...clone(existing.result), applied: false, reason: stale ? 'stale' : 'duplicate' } };
      }
      const result = store.applyFlowCommandToState(state, sourceChatId, command, {
        sourceMessageId, sourceDate, now: now(), ...(ttlMs === undefined ? {} : { ttlMs }),
      });
      if (result.reason === 'stale') return { key: null, status: 'stale', result };
      const text = renderResult(clone(result));
      if (typeof text !== 'string' || !text || text.length > 4096) throw fault('FLOW_ACK_INVALID_TEXT');
      records[key] = { version: 1, key, sourceChatId, sourceMessageId, sourceDate: sourceDate ?? null, sourceUserId,
        destinationChatId, destinationThreadId, commandDigest, result: clone(result), text,
        status: 'pending', attempts: 0, nextAttemptAt: 0, lastOutcome: 'not-sent', createdAt: now(), receipt: null };
      commit();
      return { key, status: 'pending', result, text };
    });
  }
  function changeJob(key, change) {
    return store.withFlowTransaction((state, commit) => {
      const job = ledger(state)[key];
      if (!job) throw fault('FLOW_ACK_NOT_FOUND');
      change(job); commit(); return clone(job);
    });
  }
  function resultFor(job) { return { status: job.status === 'delivered' ? 'delivered' : 'pending',
    key: job.key, ...(job.receipt ? { receipt: clone(job.receipt) } : {}), nextAttemptAt: job.nextAttemptAt }; }
  function deliveryReceipt(message, job, actorId) {
    if (!message || !Number.isSafeInteger(message.message_id) || message.message_id <= 0
        || String(message.chat?.id) !== job.destinationChatId
        || (message.from?.id != null && String(message.from.id) !== actorId)
        || (job.destinationThreadId != null && message.message_thread_id !== job.destinationThreadId)) throw fault('FLOW_ACK_INVALID_RECEIPT');
    return { chatId: job.destinationChatId, messageId: message.message_id, actorId,
      threadId: message.message_thread_id ?? null,
      telegramSenderId: message.from?.id == null ? null : String(message.from.id), acceptedAt: now() };
  }
  async function attemptDelivery(key, { actorId, sendOnce, log }) {
    if (typeof actorId !== 'string' || !actorId || typeof sendOnce !== 'function') throw fault('FLOW_ACK_INVALID_ADAPTER');
    if (!/^[a-f0-9]{64}$/.test(key)) throw fault('FLOW_ACK_INVALID_KEY');
    const release = trySenderLock(path.join(`${store.FLOW_FILE}.ack-locks`, key));
    if (!release) return { key, status: 'busy' };
    try {
      let job = readAcknowledgement(key);
      if (!job) throw fault('FLOW_ACK_NOT_FOUND');
      if (job.status === 'delivered' || now() < job.nextAttemptAt) return resultFor(job);
      // A crashed prior sender is unknown, never acknowledged based on a lease.
      job = changeJob(key, (record) => {
        record.status = 'sending'; record.lastOutcome = 'unknown'; record.actorId = actorId;
        record.attempts++; record.lastStartedAt = now();
      });
      let receipt;
      try {
        const message = await sendOnce(clone(job));
        if (message === false || message?.skipped) throw fault('FLOW_ACK_NOT_SENT');
        receipt = deliveryReceipt(message, job, actorId);
      } catch (cause) {
        const error = cause && typeof cause === 'object' ? cause : fault('FLOW_ACK_SEND_FAILED');
        const status = Number(error.status || error.statusCode || error.error_code || 0);
        const retryAfterMs = Math.max(0, Number(error.retryAfterMs) || 0,
          (Number(error.retryAfter || error.parameters?.retry_after) || 0) * 1000);
        const delay = Math.max(Number.isFinite(retryAfterMs) ? retryAfterMs : 0,
          status >= 400 && status < 500 && status !== 429 ? 60000 : Math.min(500 * 2 ** Math.min(job.attempts - 1, 7), 60000));
        job = changeJob(key, (record) => {
          record.status = 'pending'; record.lastOutcome = error.code === 'FLOW_ACK_NOT_SENT'
            ? 'not-sent' : (status >= 400 && status < 500 ? 'rejected' : 'unknown');
          record.lastError = { code: /^[A-Z0-9_]+$/.test(error.code || '') ? error.code : 'SEND_FAILED', status };
          record.nextAttemptAt = Math.min(Number.MAX_SAFE_INTEGER, now() + delay);
        });
        logSafely(log, key, `pending/${job.lastOutcome}`, error);
        return resultFor(job);
      }
      // We now KNOW Telegram accepted this message. Hold the sender lock and
      // retry only the local commit. Never call sendOnce again in this process.
      let commitFailures = 0;
      for (;;) {
        try {
          job = changeJob(key, (record) => {
            record.status = 'delivered'; record.lastOutcome = 'accepted'; record.receipt = receipt;
            record.nextAttemptAt = 0; record.lastError = null;
          });
          return resultFor(job);
        } catch (error) {
          if (commitFailures === 0 || commitFailures % 60 === 0) logSafely(log, key, 'receipt-persistence-retry', error);
          commitFailures++;
          await sleep(Math.max(1, receiptRetryMs));
        }
      }
    } finally {
      try { release(); } catch (error) { logSafely(log, key, 'sender-lock-release-error', error); }
    }
  }
  function deliverFlowAcknowledgement(key, options = {}) {
    const id = identity(key);
    if (deliveries.has(id)) return deliveries.get(id);
    const task = Promise.resolve().then(() => attemptDelivery(key, options)).finally(() => deliveries.delete(id));
    deliveries.set(id, task); return task;
  }
  function recoverPendingFlowAcknowledgements({ actorId, mayDeliver, sendOnce, log } = {}) {
    if (recoveries.has(store.FLOW_FILE)) return recoveries.get(store.FLOW_FILE);
    const task = Promise.resolve().then(async () => {
      if (typeof mayDeliver !== 'function') throw fault('FLOW_ACK_MISSING_AUTHORIZATION');
      const jobs = Object.values(ledger(store.readFlow({ strict: true })))
        .filter((job) => job.status !== 'delivered' && job.nextAttemptAt <= now()).map(clone);
      const allowed = [];
      for (const job of jobs) if (await mayDeliver(job)) allowed.push(job);
      return Promise.all(allowed.map((job) => deliverFlowAcknowledgement(job.key, { actorId, sendOnce, log })));
    }).finally(() => recoveries.delete(store.FLOW_FILE));
    recoveries.set(store.FLOW_FILE, task); return task;
  }
  return { prepareFlowAcknowledgement, deliverFlowAcknowledgement, recoverPendingFlowAcknowledgements,
    readAcknowledgement, acknowledgementKey };
}
module.exports = { ...createFlowAcknowledgements(), createFlowAcknowledgements, acknowledgementKey };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const { openDatabase, SCHEMA_VERSION } = require('./database.cjs');
const { createFlowStore } = require('../group-flow.cjs');
const { acknowledgementKey } = require('../group-flow-ack.cjs');
const { fault, isAdminPrincipal, assertActorOwned, createWaiters } = require('./fault.cjs');

const DEFAULT_LEASE_MS = 120000;

const MAX_LEASE_MS = 10 * 60 * 1000;

const MAX_LONG_POLL_MS = 30000;

// 只借它的纯函数：applyFlowCommandToState 不碰文件，flowFile 指向一个不存在的路径即可。
const flowAlgo = createFlowStore({ flowFile: path.join('/nonexistent', 'coord-never-read.json') });

const isChat = (v) => /^-?[1-9]\d*$/.test(String(v ?? ''));

const clampInt = (v, lo, hi, dflt) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.floor(n))) : dflt; };

const AUDIT_RETENTION_MS = 30 * 24 * 3600 * 1000;
const AUDIT_MAX_ROWS = 50_000;

function createCoordService({ dbFile, serviceName = 'project-coord', now = Date.now, log = () => {}, controlIssuers = null } = {}) {
  const { db, sql } = openDatabase(dbFile);
  const issuers = new Set(controlIssuers || ['admin', 'owner', 'operator', 'hub']);
  const isAdmin = isAdminPrincipal;
  const { wake, waitFor } = createWaiters();

  function tx(fn) {
    sql('BEGIN IMMEDIATE');
    try { const result = fn(); sql('COMMIT'); return result; }
    catch (error) { try { sql('ROLLBACK'); } catch (_) {} throw error; }
  }
  const audit = db.prepare('INSERT INTO audit (at, principal, host, op, key, outcome) VALUES (?, ?, ?, ?, ?, ?)');
  const pruneAuditByAge = db.prepare('DELETE FROM audit WHERE at < ?');
  const pruneAuditByCount = db.prepare('DELETE FROM audit WHERE seq <= (SELECT seq FROM audit ORDER BY seq DESC LIMIT 1 OFFSET ?)');
  let auditWrites = 0;
  const record = (who, op, key, outcome) => {
    try {
      audit.run(now(), who?.principal || null, who?.host || null, op, key == null ? null : String(key), outcome);
      auditWrites += 1;
      if (auditWrites % 200 === 0) {
        pruneAuditByAge.run(now() - AUDIT_RETENTION_MS);
        pruneAuditByCount.run(AUDIT_MAX_ROWS);
      }
    } catch (_) {}
  };

  // ---------- flow ----------
  const readFlowRow = db.prepare('SELECT json, revision, updated_at FROM flow_state WHERE id = 1');
  const writeFlowRow = db.prepare('UPDATE flow_state SET json = ?, revision = revision + 1, updated_at = ? WHERE id = 1');
  function loadFlow() { const row = readFlowRow.get(); return { state: JSON.parse(row.json), revision: row.revision, updatedAt: row.updated_at }; }
  function flowSnapshot() { const { state, revision, updatedAt } = loadFlow(); return { groups: state.groups, revision, updatedAt, now: now() }; }
  function flowLimit(chatId) {
    if (!isChat(chatId)) throw fault(400, 'INVALID_CHAT');
    const { state, revision } = loadFlow();
    return { chatId: String(chatId), limit: flowAlgo.applyFlowCommandToState(state, String(chatId), { action: 'status' }, { now: now() }).limit, revision, now: now() };
  }

  const getAck = db.prepare('SELECT * FROM flow_ack WHERE key = ?');
  const insertAck = db.prepare('INSERT INTO flow_ack (key, job, status, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
  const updateAck = db.prepare('UPDATE flow_ack SET job = ?, status = ?, next_attempt_at = ?, lease_token = ?, lease_actor = ?, lease_expires_at = ?, updated_at = ? WHERE key = ?');
  const rowToJob = (row) => ({ ...JSON.parse(row.job), status: row.status, nextAttemptAt: row.next_attempt_at,
    lease: row.lease_token ? { actorId: row.lease_actor, expiresAt: row.lease_expires_at, live: row.lease_expires_at > now() } : null });
  function saveAck(key, job, { leaseToken = null, leaseActor = null, leaseExpiresAt = null } = {}) {
    const { status, nextAttemptAt, lease, ...rest } = job;
    updateAck.run(JSON.stringify(rest), status, nextAttemptAt || 0, leaseToken, leaseActor, leaseExpiresAt, now(), key);
  }
  const leaseOf = (row) => ({ leaseToken: row.lease_token, leaseActor: row.lease_actor, leaseExpiresAt: row.lease_expires_at });
  const leaseLive = (row) => row.lease_token && row.lease_expires_at > now();

  function flowCommand(body, who) {
    const { sourceChatId, sourceMessageId, sourceDate = null, sourceUserId = null, destinationChatId, destinationThreadId = null, command, ttlMs } = body || {};
    if (!isChat(sourceChatId) || !isChat(destinationChatId)) throw fault(400, 'FLOW_ACK_INVALID_CHAT');
    const seq = Number(sourceMessageId); if (!Number.isSafeInteger(seq) || seq <= 0) throw fault(400, 'FLOW_ACK_INVALID_MESSAGE');
    if (sourceUserId != null && !/^[1-9]\d*$/.test(String(sourceUserId))) throw fault(400, 'FLOW_ACK_INVALID_SOURCE_USER');
    if (destinationThreadId != null && !(Number.isSafeInteger(Number(destinationThreadId)) && Number(destinationThreadId) > 0)) throw fault(400, 'FLOW_ACK_INVALID_MESSAGE');
    if (!command || !['set', 'clear', 'status'].includes(command.action)) throw fault(400, 'FLOW_ACK_INVALID_COMMAND');
    const key = acknowledgementKey(sourceChatId, seq, destinationChatId, destinationThreadId);
    const commandDigest = crypto.createHash('sha256').update(JSON.stringify([command.action, command.limit ?? null, command.asked ?? null, Boolean(command.clamped)])).digest('hex');
    return tx(() => {
      const existing = getAck.get(key);
      const { state } = loadFlow();
      if (existing) {
        const job = rowToJob(existing);
        if (job.commandDigest !== commandDigest) throw fault(409, 'FLOW_ACK_COMMAND_CONFLICT');
        if (job.sourceUserId != null && sourceUserId != null && String(job.sourceUserId) !== String(sourceUserId)) throw fault(409, 'FLOW_ACK_SOURCE_USER_CONFLICT');
        const stale = command.action !== 'status' && Number(state.groups[String(sourceChatId)]?.sourceMessageId) > seq;
        record(who, 'flow.command', key, 'duplicate');
        return { key, status: job.status, text: job.text, result: { ...job.result, applied: false, reason: stale ? 'stale' : 'duplicate' }, revision: loadFlow().revision };
      }
      const result = flowAlgo.applyFlowCommandToState(state, String(sourceChatId), command, { sourceMessageId: seq, sourceDate, now: now(), ...(ttlMs === undefined ? {} : { ttlMs }) });
      if (result.reason === 'stale') { record(who, 'flow.command', key, 'stale'); return { key: null, status: 'stale', result, revision: loadFlow().revision }; }
      if (result.applied) writeFlowRow.run(JSON.stringify(state), now());
      const job = { version: 1, key, sourceChatId: String(sourceChatId), sourceMessageId: seq, sourceDate, sourceUserId: sourceUserId == null ? null : String(sourceUserId),
        destinationChatId: String(destinationChatId), destinationThreadId: destinationThreadId == null ? null : Number(destinationThreadId),
        commandDigest, result, text: null, attempts: 0, lastOutcome: 'not-sent', createdAt: now(), receipt: null, lateReceipts: [] };
      insertAck.run(key, JSON.stringify(job), 'pending-text', 0, now(), now());
      if (result.applied) wake('flow');
      record(who, 'flow.command', key, result.applied ? 'applied' : 'noop');
      return { key, status: 'pending-text', result, revision: loadFlow().revision };
    });
  }

  function ackSetText(key, body, who) {
    const text = body?.text;
    if (typeof text !== 'string' || !text || text.length > 4096) throw fault(400, 'FLOW_ACK_INVALID_TEXT');
    return tx(() => {
      const row = getAck.get(key); if (!row) throw fault(404, 'FLOW_ACK_NOT_FOUND');
      const job = rowToJob(row);
      if (job.text == null) { job.text = text; if (job.status === 'pending-text') job.status = 'pending'; saveAck(key, job, leaseOf(row)); record(who, 'flow.ack.text', key, 'set'); }
      else if (job.text !== text) { record(who, 'flow.ack.text', key, 'conflict-kept-first'); }
      return { key, status: job.status, text: job.text, nextAttemptAt: job.nextAttemptAt, firstWriterKept: job.text !== text };
    });
  }

  function ackClaim(key, body, who) {
    const actorId = String(body?.actorId || ''); if (!actorId) throw fault(400, 'FLOW_ACK_INVALID_ADAPTER');
    assertActorOwned(actorId, who);
    const leaseMs = clampInt(body?.leaseMs, 1000, MAX_LEASE_MS, DEFAULT_LEASE_MS);
    return tx(() => {
      const row = getAck.get(key); if (!row) throw fault(404, 'FLOW_ACK_NOT_FOUND');
      const job = rowToJob(row);
      if (job.status === 'delivered') return { key, status: 'delivered', receipt: job.receipt };
      if (job.status === 'pending-text' || job.text == null) return { key, status: 'pending-text', result: job.result };
      if (leaseLive(row)) return { key, status: 'busy', retryAfterMs: Math.max(1, row.lease_expires_at - now()), holder: row.lease_actor };
      // 超时只说明持有人失联。保留原令牌供迟到回执补写，旧记录没有确证也不换主。
      if (job.status !== 'pending' || job.lateReceipts?.length
          || job.attempts !== 0 && job.retryProven !== true) {
        if (job.status !== 'manual') {
          job.status = 'manual';
          saveAck(key, job, leaseOf(row));
          record(who, 'flow.ack.claim', key, 'manual');
        }
        return { key, status: 'manual' };
      }
      if (now() < job.nextAttemptAt) return { key, status: 'pending', nextAttemptAt: job.nextAttemptAt };
      const token = crypto.randomUUID();
      job.retryProven = false;
      job.status = 'sending'; job.lastOutcome = 'unknown'; job.actorId = actorId; job.attempts += 1; job.lastStartedAt = now();
      saveAck(key, job, { leaseToken: token, leaseActor: actorId, leaseExpiresAt: now() + leaseMs });
      record(who, 'flow.ack.claim', key, `claimed:${actorId}`);
      const { lease, ...clean } = job;
      return { key, status: 'claimed', intentRecorded: true, token, leaseExpiresAt: now() + leaseMs, job: clean };
    });
  }
  function requireToken(row, token, who, op, key) {
    if (!row.lease_token || row.lease_token !== token) throw fault(409, 'FENCED', 'lease token is not the current holder', { holder: row.lease_actor || null, auditOp: op, auditKey: key });
  }
  // 事务里抛出的 409 会连审计一起回滚：在事务外补一行审计（审计不改状态，丢一行也不影响正确性，但要尽量留痕）
  function auditFenced(error, who) { if (error && error.code === 'FENCED' && error.auditOp) record(who, error.auditOp, error.auditKey, 'fenced'); throw error; }
  function ackRenew(key, body, who) {
    const leaseMs = clampInt(body?.leaseMs, 1000, MAX_LEASE_MS, DEFAULT_LEASE_MS);
    try { return tx(() => {
      const row = getAck.get(key); if (!row) throw fault(404, 'FLOW_ACK_NOT_FOUND');
      requireToken(row, body?.token, who, 'flow.ack.renew', key);
      if (row.lease_expires_at <= now()) throw fault(409, 'FENCED', 'lease already expired', { auditOp: 'flow.ack.renew', auditKey: key });
      const job = rowToJob(row); saveAck(key, job, { ...leaseOf(row), leaseExpiresAt: now() + leaseMs });
      return { key, leaseExpiresAt: now() + leaseMs };
    }); } catch (error) { auditFenced(error, who); }
  }
  function ackComplete(key, body, who) {
    const receipt = body?.receipt;
    if (!receipt || !Number.isSafeInteger(receipt.messageId) || receipt.messageId <= 0 || !receipt.chatId || !receipt.actorId) throw fault(400, 'FLOW_ACK_INVALID_RECEIPT');
    // 围栏拒绝也要落盘（lateReceipts + 审计），所以先提交事务再抛 409
    const outcome = tx(() => {
      const row = getAck.get(key); if (!row) throw fault(404, 'FLOW_ACK_NOT_FOUND');
      const job = rowToJob(row);
      if (String(receipt.chatId) !== job.destinationChatId || (job.destinationThreadId != null && receipt.threadId !== job.destinationThreadId)) throw fault(400, 'FLOW_ACK_INVALID_RECEIPT');
      if (job.status === 'delivered') {
        // 已经有回执了：这是同一持有者的幂等重试，或一个迟到的第二次发送（那就是真实世界里的双回执，记下来别藏）
        const same = job.receipt && job.receipt.messageId === receipt.messageId;
        if (!same) { job.lateReceipts.push({ ...receipt, recordedAt: now(), reason: 'after-delivered' }); saveAck(key, job, leaseOf(row)); }
        record(who, 'flow.ack.complete', key, same ? 'idempotent' : 'late-duplicate-recorded');
        return { key, status: 'delivered', receipt: job.receipt, duplicateReceipt: !same };
      }
      if (!row.lease_token || row.lease_token !== body?.token) {
        // 围栏：租约已过期并被别人拿走。这条消息确实发出去了，所以记进 lateReceipts（审计用）但不算 delivered——
        // 现任持有者的回执才算数。这就是「分区期间至多一次退化为至少一次」的落点，不粉饰。
        job.lateReceipts.push({ ...receipt, recordedAt: now(), reason: 'fenced' }); saveAck(key, job, leaseOf(row));
        record(who, 'flow.ack.complete', key, 'fenced-recorded');
        return { fenced: true, holder: row.lease_actor || null };
      }
      job.status = 'delivered'; job.lastOutcome = 'accepted'; job.receipt = { ...receipt, acceptedAt: now() }; job.nextAttemptAt = 0; job.lastError = null;
      saveAck(key, job); record(who, 'flow.ack.complete', key, 'delivered');
      return { key, status: 'delivered', receipt: job.receipt };
    });
    if (outcome.fenced) throw fault(409, 'FENCED', 'lease token is not the current holder', { holder: outcome.holder });
    return outcome;
  }
  function ackFail(key, body, who) {
    try { return tx(() => {
      const row = getAck.get(key); if (!row) throw fault(404, 'FLOW_ACK_NOT_FOUND');
      requireToken(row, body?.token, who, 'flow.ack.fail', key);
      const job = rowToJob(row);
      const status = Number(body?.status || 0);
      const retryAfterMs = Math.max(0, Number(body?.retryAfterMs) || 0);
      job.retryProven = body?.retryProven === true && body.outcome === 'not-sent'
        && status < 500 && !job.lateReceipts?.length;
      const outcome = job.retryProven ? 'not-sent' : 'unknown';
      const delay = Math.max(retryAfterMs, status >= 400 && status < 500 && status !== 429 ? 60000 : Math.min(500 * 2 ** Math.min(job.attempts - 1, 7), 60000));
      job.status = job.retryProven ? 'pending' : 'manual';
      job.lastOutcome = outcome; job.nextAttemptAt = Math.min(Number.MAX_SAFE_INTEGER, now() + delay);
      job.lastError = { code: /^[A-Z0-9_]+$/.test(body?.errorCode || '') ? body.errorCode : 'SEND_FAILED', status };
      saveAck(key, job); record(who, 'flow.ack.fail', key, outcome);
      return { key, status: job.status, nextAttemptAt: job.nextAttemptAt, lastOutcome: outcome };
    }); } catch (error) { auditFenced(error, who); }
  }
  function ackGet(key) { const row = getAck.get(key); if (!row) throw fault(404, 'FLOW_ACK_NOT_FOUND'); return rowToJob(row); }
  const listRecoverable = db.prepare('SELECT * FROM flow_ack WHERE status != ? AND next_attempt_at <= ? AND (lease_token IS NULL OR lease_expires_at <= ?) ORDER BY created_at');
  function ackRecoverable() { return { now: now(), jobs: listRecoverable.all('delivered', now(), now()).map((row) => { const { lease, ...job } = rowToJob(row); return job; }) }; }

  // ---------- rate limit ----------
  const getRate = db.prepare('SELECT * FROM rate_limit WHERE chat_id = ?');
  const upsertRate = db.prepare(`INSERT INTO rate_limit (chat_id, last_sent_at, grants, lease_token, lease_actor, lease_expires_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chat_id) DO UPDATE SET last_sent_at = excluded.last_sent_at, grants = excluded.grants, lease_token = excluded.lease_token, lease_actor = excluded.lease_actor, lease_expires_at = excluded.lease_expires_at, updated_at = excluded.updated_at`);
  const setRateRequest = db.prepare('UPDATE rate_limit SET request_key = ? WHERE chat_id = ?');
  function rateTryAcquire(chatId, actorId, intervalMs, leaseMs, who, requestKey) {
    return tx(() => {
      const row = getRate.get(chatId) || { chat_id: chatId, last_sent_at: 0, grants: 0, lease_token: null, lease_actor: null, lease_expires_at: null };
      if (row.lease_token && row.lease_expires_at > now()) {
        if (requestKey && requestKey === row.request_key && actorId === row.lease_actor) {
          return { status: 'granted', token: row.lease_token, leaseExpiresAt: row.lease_expires_at, waitBeforeSendMs: Math.max(0, row.last_sent_at + intervalMs - now()), serverNow: now(), lastSentAt: row.last_sent_at };
        }
        return { status: 'busy', holder: row.lease_actor, retryAfterMs: Math.max(1, row.lease_expires_at - now()) };
      }
      const token = crypto.randomUUID();
      upsertRate.run(chatId, row.last_sent_at, row.grants + 1, token, actorId, now() + leaseMs, now());
      setRateRequest.run(requestKey, chatId);
      record(who, 'rate.acquire', chatId, row.lease_token ? `reclaimed-from:${row.lease_actor}` : 'granted');
      return { status: 'granted', token, leaseExpiresAt: now() + leaseMs, waitBeforeSendMs: Math.max(0, row.last_sent_at + intervalMs - now()), serverNow: now(), lastSentAt: row.last_sent_at };
    });
  }
  async function rateAcquire(chatId, body, who, signal = null) {
    if (!isChat(chatId)) throw fault(400, 'INVALID_CHAT');
    const actorId = String(body?.actorId || ''); if (!actorId) throw fault(400, 'INVALID_ACTOR');
    assertActorOwned(actorId, who);
    const intervalMs = clampInt(body?.intervalMs, 0, 3600000, 10000);
    const leaseMs = clampInt(body?.leaseMs, 1000, MAX_LEASE_MS, DEFAULT_LEASE_MS);
    const deadline = now() + clampInt(body?.waitMs, 0, MAX_LONG_POLL_MS, 0);
    const requestKey = typeof body?.requestId === 'string' && body.requestId
      ? JSON.stringify([who.principal, who.host, actorId, body.requestId]) : null;
    for (;;) {
      if (signal?.aborted) return { status: 'aborted' };
      const result = rateTryAcquire(chatId, actorId, intervalMs, leaseMs, who, requestKey);
      if (result.status === 'granted') {
        if (signal?.aborted) {
          if (!requestKey) rateRelease(chatId, { token: result.token }, who);
          return { status: 'aborted' };
        }
        return result;
      }
      const remaining = deadline - now();
      if (remaining <= 0) return result;
      await waitFor(`rate:${chatId}`, Math.min(remaining, result.retryAfterMs), signal);
      if (signal?.aborted) return { status: 'aborted' };
    }
  }
  function rateRenew(chatId, body, who) {
    const leaseMs = clampInt(body?.leaseMs, 1000, MAX_LEASE_MS, DEFAULT_LEASE_MS);
    try { return tx(() => {
      const row = getRate.get(chatId);
      if (!row || row.lease_token !== body?.token) throw fault(409, 'FENCED', 'lease token is not the current holder', { auditOp: 'rate.renew', auditKey: chatId });
      if (row.lease_expires_at <= now()) throw fault(409, 'FENCED', 'lease already expired', { auditOp: 'rate.renew', auditKey: chatId });
      upsertRate.run(chatId, row.last_sent_at, row.grants, row.lease_token, row.lease_actor, now() + leaseMs, now());
      return { leaseExpiresAt: now() + leaseMs };
    }); } catch (error) { auditFenced(error, who); }
  }
  function rateSent(chatId, body, who) {
    return tx(() => {
      const row = getRate.get(chatId) || { last_sent_at: 0, grants: 0, lease_token: null, lease_actor: null, lease_expires_at: null };
      const fenced = row.lease_token !== body?.token;
      // 消息已经真的发出去了：即使围栏失效也要如实记 last_sent_at（只会让别人多等，不会让人少等）
      upsertRate.run(chatId, Math.max(row.last_sent_at, now()), row.grants, row.lease_token, row.lease_actor, row.lease_expires_at, now());
      record(who, 'rate.sent', chatId, fenced ? 'fenced-but-recorded' : 'recorded');
      return { recorded: true, fenced, lastSentAt: now() };
    });
  }
  function rateRelease(chatId, body, who) {
    const result = tx(() => {
      const row = getRate.get(chatId);
      if (!row || row.lease_token !== body?.token) { record(who, 'rate.release', chatId, 'stolen'); return { released: false, reason: 'stolen' }; }
      upsertRate.run(chatId, row.last_sent_at, row.grants, null, null, null, now());
      record(who, 'rate.release', chatId, 'released');
      return { released: true };
    });
    wake(`rate:${chatId}`);
    return result;
  }
  function rateGet(chatId) { const row = getRate.get(chatId); return row ? { chatId, lastSentAt: row.last_sent_at, grants: row.grants, lease: row.lease_token ? { actorId: row.lease_actor, expiresAt: row.lease_expires_at, live: row.lease_expires_at > now() } : null, now: now() } : { chatId, lastSentAt: 0, grants: 0, lease: null, now: now() }; }

  // ---------- migration journal ----------
  const getMig = db.prepare('SELECT * FROM migration WHERE pair = ?');
  const listMig = db.prepare('SELECT * FROM migration ORDER BY created_at');
  const upsertMig = db.prepare(`INSERT INTO migration (pair, from_chat, to_chat, row_json, notification, lease_token, lease_actor, lease_expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(pair) DO UPDATE SET row_json = excluded.row_json, notification = excluded.notification, lease_token = excluded.lease_token, lease_actor = excluded.lease_actor, lease_expires_at = excluded.lease_expires_at, updated_at = excluded.updated_at`);
  const migRow = (r) => ({ ...JSON.parse(r.row_json), notification: r.notification, lease: r.lease_token ? { actorId: r.lease_actor, expiresAt: r.lease_expires_at, live: r.lease_expires_at > now() } : null });
  function migrationRecord(body, who) {
    const from = String(body?.from ?? ''), to = String(body?.to ?? '');
    if (!isChat(from) || !isChat(to)) throw fault(400, 'INVALID_CHAT');
    const pair = `${from}->${to}`;
    return tx(() => {
      const existing = getMig.get(pair);
      if (existing) { record(who, 'migration.record', pair, 'duplicate'); return { pair, created: false, row: migRow(existing) }; }
      const row = { from, to, retryProven: true, title: body?.title ?? null, source: body?.source ?? null, detectedAt: now(), detectedBy: who.principal || null };
      upsertMig.run(pair, from, to, JSON.stringify(row), 'pending', null, null, null, now(), now());
      record(who, 'migration.record', pair, 'created');
      return { pair, created: true, row: { ...row, notification: 'pending', lease: null } };
    });
  }
  function migrationClaim(pair, body, who) {
    const actorId = String(body?.actorId || ''); if (!actorId) throw fault(400, 'INVALID_ACTOR');
    assertActorOwned(actorId, who);
    const leaseMs = clampInt(body?.leaseMs, 1000, MAX_LEASE_MS, DEFAULT_LEASE_MS);
    return tx(() => {
      const r = getMig.get(pair); if (!r) throw fault(404, 'MIGRATION_NOT_FOUND');
      if (r.notification === 'delivered') return { pair, status: 'delivered', row: migRow(r) };
      if (r.lease_token && r.lease_expires_at > now()) return { pair, status: 'busy', holder: r.lease_actor, retryAfterMs: Math.max(1, r.lease_expires_at - now()) };
      const pendingRow = JSON.parse(r.row_json);
      if (r.notification !== 'pending' || r.lease_token || pendingRow.retryProven !== true || pendingRow.lateDeliveries?.length) {
        if (r.notification !== 'manual') {
          upsertMig.run(pair, r.from_chat, r.to_chat, r.row_json, 'manual', r.lease_token, r.lease_actor,
            r.lease_expires_at, r.created_at, now());
          record(who, 'migration.claim', pair, 'manual');
        }
        return { pair, status: 'manual' };
      }
      if (Number(pendingRow.nextAttemptAt) > now()) return { pair, status: 'pending', nextAttemptAt: Number(pendingRow.nextAttemptAt) };
      const token = crypto.randomUUID();
      pendingRow.retryProven = false;
      pendingRow.attempts = (pendingRow.attempts || 0) + 1;
      const sending = JSON.stringify(pendingRow);
      upsertMig.run(pair, r.from_chat, r.to_chat, sending, 'sending', token, actorId, now() + leaseMs, r.created_at, now());
      record(who, 'migration.claim', pair, `claimed:${actorId}`);
      return { pair, status: 'claimed', intentRecorded: true, token, leaseExpiresAt: now() + leaseMs,
        row: migRow({ ...r, row_json: sending, notification: 'sending', lease_token: token, lease_actor: actorId, lease_expires_at: now() + leaseMs }) };
    });
  }
  function migrationDelivered(pair, body, who) {
    if (!Number.isSafeInteger(body?.detail?.messageId) || body.detail.messageId <= 0) {
      throw fault(400, 'MIGRATION_INVALID_RECEIPT');
    }
    const outcome = tx(() => {
      const r = getMig.get(pair); if (!r) throw fault(404, 'MIGRATION_NOT_FOUND');
      const row = JSON.parse(r.row_json);
      if (r.notification === 'delivered') { record(who, 'migration.delivered', pair, 'idempotent'); return { pair, status: 'delivered', row: migRow(r) }; }
      if (!r.lease_token || r.lease_token !== body?.token) {
        row.lateDeliveries = [...(row.lateDeliveries || []), { by: who.principal, at: now(), detail: body?.detail ?? null }];
        upsertMig.run(pair, r.from_chat, r.to_chat, JSON.stringify(row), r.notification, r.lease_token, r.lease_actor, r.lease_expires_at, r.created_at, now());
        record(who, 'migration.delivered', pair, 'fenced-recorded');
        return { fenced: true, holder: r.lease_actor || null };
      }
      row.deliveredAt = now(); row.deliveredBy = who.principal || null; row.deliveryDetail = body?.detail ?? null;
      upsertMig.run(pair, r.from_chat, r.to_chat, JSON.stringify(row), 'delivered', null, null, null, r.created_at, now());
      record(who, 'migration.delivered', pair, 'delivered');
      return { pair, status: 'delivered', row: { ...row, notification: 'delivered', lease: null } };
    });
    if (outcome.fenced) throw fault(409, 'FENCED', 'lease token is not the current holder', { holder: outcome.holder });
    return outcome;
  }
  function migrationFail(pair, body, who) {
    // 通知发失败（如 429）：像今天的 persistRetryDeadline 一样把 nextAttemptAt 记下来（单调取大），释放租约让别人也能在期限后接手
    try { return tx(() => {
      const r = getMig.get(pair); if (!r) throw fault(404, 'MIGRATION_NOT_FOUND');
      if (!r.lease_token || r.lease_token !== body?.token) throw fault(409, 'FENCED', 'lease token is not the current holder', { auditOp: 'migration.fail', auditKey: pair });
      const row = JSON.parse(r.row_json);
      row.retryProven = body?.retryProven === true && !row.lateDeliveries?.length;
      const status = row.retryProven ? 'pending' : 'manual';
      if (row.retryProven) {
        const next = now() + Math.max(1000, Number(body?.retryAfterMs) || 0);
        row.nextAttemptAt = Math.min(Number.MAX_SAFE_INTEGER, Math.max(Number(row.nextAttemptAt) || 0, next));
      }
      row.lastError = row.retryProven ? 'NOT_SENT' : 'UNKNOWN';
      upsertMig.run(pair, r.from_chat, r.to_chat, JSON.stringify(row), status, null, null, null, r.created_at, now());
      record(who, 'migration.fail', pair, String(row.lastError || ''));
      return { pair, status, nextAttemptAt: row.nextAttemptAt || 0 };
    }); } catch (error) { auditFenced(error, who); }
  }
  function migrationRelease(pair, body, who) {
    return tx(() => {
      const r = getMig.get(pair); if (!r) throw fault(404, 'MIGRATION_NOT_FOUND');
      if (!r.lease_token || r.lease_token !== body?.token) { record(who, 'migration.release', pair, 'stolen'); return { released: false }; }
      upsertMig.run(pair, r.from_chat, r.to_chat, r.row_json, 'manual', r.lease_token, r.lease_actor, 0, r.created_at, now());
      return { released: true };
    });
  }
  function migrationList() { return { now: now(), rows: listMig.all().map(migRow) }; }

  // ---------- downtime control ----------
  const insertCmd = db.prepare('INSERT INTO control_command (target, kind, idem_key, payload, issued_by, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  const getCmdByIdem = db.prepare('SELECT * FROM control_command WHERE idem_key = ?');
  const getCmd = db.prepare('SELECT * FROM control_command WHERE seq = ?');
  const listCmds = db.prepare('SELECT * FROM control_command WHERE target = ? AND seq > ? ORDER BY seq LIMIT ?');
  const latestCmd = db.prepare('SELECT * FROM control_command WHERE target = ? AND (? IS NULL OR kind = ?) ORDER BY seq DESC LIMIT 1');
  const updateCmd = db.prepare('UPDATE control_command SET observed_at = ?, observed_by = ?, consumed_at = ?, consumed_by = ?, receipts = ? WHERE seq = ?');
  const cmdRow = (r) => ({ seq: r.seq, target: r.target, kind: r.kind, idemKey: r.idem_key, payload: JSON.parse(r.payload), issuedBy: r.issued_by, createdAt: r.created_at,
    observedAt: r.observed_at, observedBy: r.observed_by, consumedAt: r.consumed_at, consumedBy: r.consumed_by, receipts: JSON.parse(r.receipts) });
  function controlIssue(target, body, who) {
    if (who?.isolated && !isAdmin(who.principal) && !issuers.has(who.principal)) throw fault(403, 'FORBIDDEN');
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(String(target || ''))) throw fault(400, 'INVALID_TARGET');
    const kind = String(body?.kind || ''); if (!/^[a-z][a-z0-9-]{0,31}$/.test(kind)) throw fault(400, 'INVALID_KIND');
    const idemKey = String(body?.idemKey || ''); if (!idemKey || idemKey.length > 200) throw fault(400, 'INVALID_IDEM_KEY');
    const payload = body?.payload === undefined ? {} : body.payload;
    const result = tx(() => {
      const existing = getCmdByIdem.get(idemKey);
      if (existing) {
        if (existing.target !== target || existing.kind !== kind) throw fault(409, 'IDEM_CONFLICT');
        record(who, 'control.issue', idemKey, 'duplicate');
        return { created: false, command: cmdRow(existing) };
      }
      const info = insertCmd.run(target, kind, idemKey, JSON.stringify(payload), who.principal || null, now());
      record(who, 'control.issue', idemKey, `created:${target}/${kind}`);
      return { created: true, command: cmdRow(getCmd.get(Number(info.lastInsertRowid))) };
    });
    wake(`control:${target}`);
    return result;
  }
  async function controlPoll(target, query, who = null, signal = null) {
    if (who?.isolated && !isAdmin(who.principal) && who.principal !== target) throw fault(403, 'FORBIDDEN');
    const after = clampInt(query.get('after'), 0, Number.MAX_SAFE_INTEGER, 0);
    const limit = clampInt(query.get('limit'), 1, 200, 50);
    const deadline = now() + clampInt(query.get('waitMs'), 0, MAX_LONG_POLL_MS, 0);
    for (;;) {
      const rows = listCmds.all(target, after, limit).map(cmdRow);
      if (rows.length || now() >= deadline || signal?.aborted) return { now: now(), commands: rows };
      await waitFor(`control:${target}`, deadline - now(), signal);
    }
  }
  function controlReceipt(seq, body, who) {
    const stage = String(body?.stage || ''); if (!['observed', 'consumed', 'note'].includes(stage)) throw fault(400, 'INVALID_STAGE');
    const updated = tx(() => {
      const r = getCmd.get(Number(seq)); if (!r) throw fault(404, 'COMMAND_NOT_FOUND');
      if (who?.isolated && !isAdmin(who.principal) && who.principal !== r.target) throw fault(403, 'FORBIDDEN');
      const receipts = JSON.parse(r.receipts);
      receipts.push({ stage, by: who.principal || null, host: who.host || null, at: now(), detail: body?.detail ?? null });
      const observedAt = r.observed_at ?? (stage === 'observed' || stage === 'consumed' ? now() : null);
      const observedBy = r.observed_by ?? (observedAt ? who.principal || null : null);
      const consumedAt = r.consumed_at ?? (stage === 'consumed' ? now() : null);
      const consumedBy = r.consumed_by ?? (consumedAt ? who.principal || null : null);
      updateCmd.run(observedAt, observedBy, consumedAt, consumedBy, JSON.stringify(receipts), r.seq);
      record(who, 'control.receipt', String(r.seq), stage);
      return cmdRow(getCmd.get(r.seq));
    });
    wake(`control-receipt:${updated.seq}`);
    return updated;
  }
  function controlLatest(target, query, who = null) {
    if (who?.isolated && !isAdmin(who.principal) && !issuers.has(who.principal) && who.principal !== target) throw fault(403, 'FORBIDDEN');
    const kind = query.get('kind') || null; const r = latestCmd.get(target, kind, kind); return { now: now(), command: r ? cmdRow(r) : null };
  }
  async function controlGet(seq, query, who = null, signal = null) {
    const wantStage = query.get('waitFor'); const deadline = now() + clampInt(query.get('waitMs'), 0, MAX_LONG_POLL_MS, 0);
    for (;;) {
      const r = getCmd.get(Number(seq)); if (!r) throw fault(404, 'COMMAND_NOT_FOUND');
      if (who?.isolated && !isAdmin(who.principal) && !issuers.has(who.principal) && r.target !== who.principal) throw fault(403, 'FORBIDDEN');
      const c = cmdRow(r);
      const satisfied = !wantStage || (wantStage === 'observed' && c.observedAt) || (wantStage === 'consumed' && c.consumedAt);
      if (satisfied || now() >= deadline || signal?.aborted) return c;
      await waitFor(`control-receipt:${Number(seq)}`, deadline - now(), signal);
    }
  }

  function health() {
    const { revision } = loadFlow();
    return { ok: true, service: serviceName, schema: SCHEMA_VERSION, now: now(), flowRevision: revision,
      pendingAcks: db.prepare("SELECT COUNT(*) AS n FROM flow_ack WHERE status != 'delivered'").get().n,
      liveRateLeases: db.prepare('SELECT COUNT(*) AS n FROM rate_limit WHERE lease_token IS NOT NULL AND lease_expires_at > ?').get(now()).n,
      unconsumedCommands: db.prepare('SELECT COUNT(*) AS n FROM control_command WHERE consumed_at IS NULL').get().n };
  }
  async function flowWait(query, signal = null) {
    const after = clampInt(query.get('after'), -1, Number.MAX_SAFE_INTEGER, -1);
    const deadline = now() + clampInt(query.get('waitMs'), 0, MAX_LONG_POLL_MS, 0);
    for (;;) {
      const snap = flowSnapshot();
      if (snap.revision > after || now() >= deadline || signal?.aborted) return snap;
      await waitFor('flow', deadline - now(), signal);
    }
  }
  function audits(query, who = null) {
    if (who?.isolated && !isAdmin(who.principal)) throw fault(403, 'FORBIDDEN');
    const limit = clampInt(query.get('limit'), 1, 500, 100);
    return { rows: db.prepare('SELECT * FROM audit ORDER BY seq DESC LIMIT ?').all(limit) };
  }

  return { db, health, flowSnapshot, flowWait, flowLimit, flowCommand, ackSetText, ackClaim, ackRenew, ackComplete, ackFail, ackGet, ackRecoverable,
    rateAcquire, rateRenew, rateSent, rateRelease, rateGet, migrationRecord, migrationClaim, migrationDelivered, migrationFail, migrationRelease, migrationList,
    controlIssue, controlPoll, controlReceipt, controlGet, controlLatest, audits, close: () => db.close() };
}

module.exports = { createCoordService, DEFAULT_LEASE_MS };

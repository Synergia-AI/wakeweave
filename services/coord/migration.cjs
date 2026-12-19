// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// 迁群 journal 的 coord 版。与 shared/group-migration.cjs 同名 API（全部 async）：
//   detectMigration(update) / recordMigration(event) / handleUpdate(update, {notify, log}) / pendingMigrations() / retryPendingNotifications({notify, log})
// 去重键仍是 `from->to`；「记过」≠「通知过」；delivered 只在 notify 真正成功后由持租约者写入。
// 领取即持久登记本次尝试。结果未知时保留人工核对，收到回执后只补写。
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { detectMigration } = require('../group-migration.cjs');

const DEFAULT_LEASE_MS = 120000;
function createCoordMigrationStore({ client, receiptDir, now = Date.now, leaseMs = DEFAULT_LEASE_MS, actorId = null } = {}) {
  if (!client) throw new Error('createCoordMigrationStore needs a coord client');
  const me = () => actorId || `${client.principal}:${process.pid}`;
  const inFlight = new Map();
  const local = new Map();
  const fileOf = pair => path.join(receiptDir, createHash('sha256').update(pair).digest('hex') + '.json');
  function save(record) {
    local.set(record.pair, record);
    if (!receiptDir) return;
    const file = fileOf(record.pair);
    const tmp = file + '.' + randomUUID();
    fs.writeFileSync(tmp, JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true });
    fs.renameSync(tmp, file);
    const fd = fs.openSync(receiptDir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
  function saved(pair) {
    if (local.has(pair)) return local.get(pair);
    if (!receiptDir) return;
    let record;
    try { record = JSON.parse(fs.readFileSync(fileOf(pair), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (record.pair !== pair || !record.token || !Number.isSafeInteger(record.detail?.messageId)
        || record.detail.messageId <= 0) throw new Error('迁群回执损坏，需人工核对');
    return record;
  }
  const maxDeliveredRetries = 60;
  const settleRetries = new Map();
  async function settle({ pair, token, detail }, log) {
    const count = (settleRetries.get(pair) || 0) + 1;
    if (count > maxDeliveredRetries) {
      log?.(`[migration] ${pair} 补写回执超过 ${maxDeliveredRetries} 次，转人工核对`);
      return { pair, status: 'manual' };
    }
    settleRetries.set(pair, count);
    try {
      const result = await client.migrationDelivered(pair, token, detail);
      if (result.status !== 'delivered') throw new Error('迁群回执未确认');
      if (receiptDir) fs.rmSync(fileOf(pair), { force: true });
      local.delete(pair);
      settleRetries.delete(pair);
      return { pair, status: 'delivered', row: result.row };
    } catch (error) {
      log?.('[migration] 迁群已发送，等待补写回执');
      return { pair, status: 'unrecorded' };
    }
  }
  async function recordMigration(event) {
    const r = await client.migrationRecord({ from: event.from, to: event.to,
      title: event.title ?? null, source: event.source ?? null });
    if (typeof r?.created !== 'boolean' || r.pair !== event.from + '->' + event.to) throw new Error('迁群登记未确认');
    return r.created;
  }
  async function deliverOne(pair, { notify, log, isDraining = () => false }) {
    if (inFlight.has(pair)) return inFlight.get(pair);
    const task = (async () => {
      const prior = saved(pair);
      if (prior) return settle(prior, log);
      if (isDraining()) return { pair, status: 'pending' };
      if (receiptDir) fs.mkdirSync(receiptDir, { recursive: true, mode: 0o700 });
      const claim = await client.migrationClaim(pair, me(), leaseMs);
      if (claim.status !== 'claimed') return { pair, status: claim.status, nextAttemptAt: claim.nextAttemptAt, holder: claim.holder };
      if (claim.intentRecorded !== true) return { pair, status: 'manual' };
      const { token, row } = claim;
      const text = `⚠️ 群迁移：「${row.title || '（无标题）'}」从 ${row.from} 变成 ${row.to}（${row.source || '?'}）。白名单不会自动改，请确认后手动更新群配置。`;
      let message;
      try {
        if (isDraining()) throw Object.assign(new Error('正在停机'), { notSent: true });
        message = await notify(text, row);
        if (!Number.isSafeInteger(message?.message_id) || message.message_id <= 0) throw new Error('缺迁群回执');
      } catch (error) {
        const retryAfterMs = Math.max(0, (Number(error?.retryAfter || error?.parameters?.retry_after) || 0) * 1000,
          Number(error?.retryAfterMs) || 0);
        const retryProven = !(error?.deliveryUnknown || error?.partialDelivery || error?.deliveryOutcome === 'unknown')
          && Number(error?.status || 0) < 500 && (error?.notSent === true || error?.deliveryOutcome === 'not-sent');
        try {
          const f = await client.migrationFail(pair, token, { retryAfterMs, retryProven });
          if (f.status === 'manual') log?.('[migration] 迁群通知结果未知，待人工核对');
          return { pair, status: f.status, nextAttemptAt: f.nextAttemptAt };
        } catch {
          log?.('[migration] 尝试结果未能登记，待人工核对');
          return { pair, status: 'manual' };
        }
      }
      const record = { pair, token, detail: { at: now(), messageId: message.message_id } };
      try { save(record); } catch { log?.('[migration] 本地回执未能持久化'); }
      return settle(record, log);
    })().finally(() => inFlight.delete(pair));
    inFlight.set(pair, task); return task;
  }
  async function handleUpdate(update, { notify = null, log = null, isDraining } = {}) {
    const event = detectMigration(update); if (!event) return null;
    await recordMigration(event);
    const pair = `${event.from}->${event.to}`;
    if (notify) Object.defineProperty(event, 'delivery', { value: deliverOne(pair, { notify, log, isDraining }), enumerable: false });
    return event;
  }
  async function pendingMigrations() { const { rows } = await client.migrationList(); return rows.filter((r) => r.notification !== 'delivered'); }
  async function retryPendingNotifications({ notify, log = null, isDraining = () => false } = {}) {
    // 已落库但响应丢失的回执也要清理，不能只枚举未完成项。
    const { rows } = await client.migrationList();
    const results = [];
    for (const row of rows) {
      if (isDraining()) break;
      const pair = row.from + '->' + row.to;
      if (row.notification === 'delivered' && !saved(pair)) continue;
      results.push(await deliverOne(pair, { notify, log, isDraining }));
    }
    const stillPending = results.filter((r) => r.status !== 'delivered');
    if (stillPending.length) { const e = new AggregateError(stillPending.map((r) => Object.assign(new Error(`${r.pair} ${r.status}`), r)), 'pending migration notifications remain'); e.results = results; throw e; }
    return results;
  }
  return { detectMigration, recordMigration, handleUpdate, pendingMigrations, retryPendingNotifications };
}

module.exports = { createCoordMigrationStore, detectMigration, DEFAULT_LEASE_MS };

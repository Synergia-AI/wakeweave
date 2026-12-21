// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');
// 群升级检测：Telegram 把普通群升级成 supergroup 时 chat.id 会变，
// 旧 ID 从此收不到消息，而各桥白名单还是旧的 —— 表现就是"它突然不理我了"。
//
// 为了让桥收得到 message_reaction，用户把 bot 设成家里几个私群的
// 管理员，触发批量升级。当时四座桥都不认识迁移事件，只能靠人类发现异常、再人工比对。
//
// Telegram 给了两个信号，这里两个都认：
//   · 旧群最后一条消息带 migrate_to_chat_id（明确告诉你搬去哪）
//   · 新群第一条消息带 migrate_from_chat_id（明确告诉你从哪来）
// 检测到就记一笔并回调，由桥去通知 owner。**不自动改配置** —— 改白名单是
// 安全边界，必须人来点头。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LOG_DIR = path.join(os.homedir(), runtimeName('coordTokenDir'));
const LOG_FILE = path.join(LOG_DIR, 'group-migrations.jsonl');

/**
 * 从一条 update 里认出群迁移。没有就返回 null。
 * @returns {{from: string, to: string, title: string|null, source: string}|null}
 */
function detectMigration(update) {
  const msg = update?.message || update?.edited_message;
  if (!msg) return null;
  const chatId = msg.chat?.id;
  const title = msg.chat?.title || null;
  if (msg.migrate_to_chat_id != null) {
    return { from: String(chatId), to: String(msg.migrate_to_chat_id), title, source: 'migrate_to' };
  }
  if (msg.migrate_from_chat_id != null) {
    return { from: String(msg.migrate_from_chat_id), to: String(chatId), title, source: 'migrate_from' };
  }
  return null;
}

function createMigrationStore({ logFile = LOG_FILE, now = Date.now } = {}) {
  const { withFileTransaction } = require('./group-flow.cjs');
  const inFlight = new Map();
  // Best effort only if the deadline append fails; a fresh process needs the row.
  const retryDeadlines = new Map();
  // Call only while holding the journal transaction: a writer's partial line
  // is not corruption until that writer has released its ownership.
  function readRowsUnlocked() {
    let text;
    try { text = fs.readFileSync(logFile, 'utf8'); } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const lines = text.split('\n');
    const rows = [];
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (!line.trim()) continue;
      const tail = index === lines.length - 1;
      let row;
      try { row = JSON.parse(line); } catch (_) {}
      const valid = row && typeof row === 'object' && row.from != null && row.to != null
        && (!row.notification || ['pending', 'delivered'].includes(row.notification))
        && (row.nextAttemptAt == null || (Number.isFinite(row.nextAttemptAt) && row.nextAttemptAt >= 0));
      if (tail || !valid) {
        const error = new Error(`migration ledger ${tail ? 'torn final record' : 'invalid complete record'} at line ${index + 1}`);
        error.code = tail ? 'GROUP_MIGRATION_LEDGER_TORN_TAIL' : 'GROUP_MIGRATION_LEDGER_CORRUPT';
        error.line = index + 1;
        throw error;
      }
      rows.push(row);
    }
    return rows;
  }
  const eventKey = (event) => `${event.from}->${event.to}`;
  function append(row) {
    const fd = fs.openSync(logFile, 'a', 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify({ ...row, at: new Date().toISOString() })}\n`);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  }
  function recordMigration(event) {
    return withFileTransaction(logFile, () => {
      if (readRowsUnlocked().some((row) => eventKey(row) === eventKey(event))) return false;
      append({ ...event, notification: 'pending' });
      return true;
    });
  }
  function pendingRowsUnlocked() {
    const pending = new Map();
    for (const row of readRowsUnlocked()) {
      const key = eventKey(row);
      if (row.notification === 'delivered') pending.delete(key);
      else pending.set(key, row);
    }
    return pending;
  }
  function pendingMigrations() {
    // Inventory includes future rows; only the delivery path filters by time.
    return withFileTransaction(logFile, () => [...pendingRowsUnlocked().values()]);
  }
  function persistRetryDeadline(event, error) {
    const hints = [Number(error?.retryAfterMs), Number(error?.retryAfter) * 1000,
      Number(error?.parameters?.retry_after) * 1000];
    const delay = Math.max(0, ...hints.filter((ms) => Number.isFinite(ms) && ms > 0));
    if (!delay) return; // Generic failures keep the caller's existing retry policy.
    const key = eventKey(event);
    const nextAttemptAt = Math.max(retryDeadlines.get(key) || 0, Math.ceil(now() + delay));
    retryDeadlines.set(key, nextAttemptAt);
    withFileTransaction(logFile, () => {
      const current = pendingRowsUnlocked().get(key);
      if (!current) { retryDeadlines.delete(key); return; } // A concurrent sender already ACKed.
      append({ ...current, notification: 'pending',
        nextAttemptAt: Math.max(current.nextAttemptAt || 0, nextAttemptAt) });
    });
  }
  function notificationText(event) {
    const where = event.title ? `「${event.title}」` : '';
    return `⚠️ 群${where}已升级为超级群，ID 变了：\n${event.from} → ${event.to}\n\n`
      + '各桥白名单还是旧 ID，在迁移前收不到这个群的消息。\n'
      + `迁移：node ${runtimeName('groupMigrationTool')} ${event.from} ${event.to} --write`;
  }
  async function deliver(event, { notify, log = () => {} }) {
    if (typeof notify !== 'function') return false;
    const key = eventKey(event);
    if (inFlight.has(key)) return inFlight.get(key);
    const task = Promise.resolve().then(async () => {
      try {
        const current = pendingMigrations().find((row) => eventKey(row) === key);
        if (!current) { retryDeadlines.delete(key); return false; }
        if (Math.max(current.nextAttemptAt || 0, retryDeadlines.get(key) || 0) > now()) return false;
        await notify(notificationText(event));
        withFileTransaction(logFile, () => {
          readRowsUnlocked();
          append({ ...event, notification: 'delivered' });
        });
        retryDeadlines.delete(key);
        return true;
      } catch (error) {
        try { persistRetryDeadline(event, error); } catch (persistenceError) {
          // Keep the original sender error (and its server wait) visible. A disk
          // failure cannot be presented as a durable cross-process deadline.
          try { error.deadlinePersistenceError = persistenceError; } catch (_) {}
          try { log(`[migrate] deadline persistence failed ${key}`); } catch (_) {}
        }
        // Observed is not delivered. Keep the durable pending record for another
        // poll/startup; caller may await delivery to prevent offset advancement.
        try { log(`[migrate] notification pending ${key}`); } catch (_) {}
        throw error;
      } finally { inFlight.delete(key); }
    });
    inFlight.set(key, task);
    return task;
  }
  async function retryPendingNotifications(options = {}) {
    const results = [];
    const failures = [];
    for (const event of pendingMigrations()) {
      try { results.push(await deliver(event, options)); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, `${failures.length} migration notifications pending`);
    return results;
  }
  function handleUpdate(update, { notify = null, log = () => {} } = {}) {
    const event = detectMigration(update);
    if (!event) return null;
    recordMigration(event);
    log(`[migrate] 群升级：${event.from} → ${event.to}（${event.source}）`);
    const delivery = deliver(event, { notify, log });
    // Compatibility for fire-and-forget callers; new durable consumers await
    // event.delivery and call retryPendingNotifications at startup/poll idle.
    delivery.catch(() => {});
    Object.defineProperty(event, 'delivery', { value: delivery });
    return event;
  }
  return { detectMigration, recordMigration, handleUpdate, pendingMigrations,
    retryPendingNotifications, LOG_FILE: logFile };
}
module.exports = { ...createMigrationStore(), createMigrationStore };

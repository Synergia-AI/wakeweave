// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');


const fs = require('node:fs');
const path = require('node:path');

function migrationIntents(directory, groupMigration) {
  const folder = path.join(directory, '.coord-flow-cache.json.sent', 'registration');
  function location(event) {
    if (![event.from, event.to].every(id => /^-?\d+$/.test(id))) throw new Error('迁群编号无效');
    return path.join(folder, event.from + '_' + event.to + '.json');
  }
  function save(event) {
    const file = location(event);
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    require('../../core/durable/inbox-journal-io.js').writeAtomic(file, JSON.stringify(event));
    for (const dir of [folder, path.dirname(folder), directory]) {
      const fd = fs.openSync(dir, 'r');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
    return file;
  }
  async function recover(isDraining) {
    if (!fs.lstatSync(folder, { throwIfNoEntry: false })) return;
    for (const name of fs.readdirSync(folder)) {
      if (isDraining()) return;
      if (!name.endsWith('.json')) continue;
      const file = path.join(folder, name);
      const event = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (location(event) !== file) throw new Error('迁群登记原件不符');
      await groupMigration.recordMigration(event);
      fs.rmSync(file, { force: true });
    }
  }
  return { save, recover };
}

function createMigrationNotifications({ directory, isDraining = () => false, sendMessage, PRIVATE_USERS, groupMigration, clock = Date.now, log = console, track = job => job }) {
  const MIGRATION_RECOVERY_INTERVAL_MS = 60000;
  const intents = directory && migrationIntents(directory, groupMigration);
  let migrationRecoveryTask = null;
  let nextMigrationRecoveryAt = 0;
  let migrationRetryAfter = 0;
  function migrationNotificationOptions() {
    return {
      log: log.log,
      isDraining,
      notify: async text => {
        const owner = [...PRIVATE_USERS][0];
        const message = await sendMessage(owner, text, null, { trackDelivery: false,
          requireMessageReceipt: true, returnMessageReceipt: true, retryTransport: false });
        if (message?.chat && String(message.chat.id) !== String(owner)) throw new Error('迁群通知收件方不符');
        return message;
      },
    };
  }
  function trackMigrationDelivery(delivery) {
    const task = (async () => {
      try { await delivery; migrationRetryAfter = 0; }
      catch (error) {
        migrationRetryAfter = clock() + MIGRATION_RECOVERY_INTERVAL_MS;
        log.error(`[migrate] 通知仍待恢复：${diagnosticError(error)}`);
      }
      finally {
        nextMigrationRecoveryAt = clock() + MIGRATION_RECOVERY_INTERVAL_MS;
        if (migrationRecoveryTask === task) migrationRecoveryTask = null;
      }
    })();
    migrationRecoveryTask = task;
    return task;
  }
  async function observeGroupMigration(update) {
    const options = migrationNotificationOptions();
    // Record every event, but coalesce delivery while another notice is active or
    // cooling down. The shared journal retains all of them for the next drain.
    if (migrationRecoveryTask || clock() < migrationRetryAfter) options.notify = null;
    const intent = intents && groupMigration.detectMigration(update);
    const file = intent && intents.save(intent);
    let event;
    try {
      event = await groupMigration.handleUpdate(update, options);
      if (file && event) fs.rmSync(file, { force: true });
    } catch (error) {
      if (!file) throw error;
      log.error('[migration] 迁群已本地登记，等待协调服务恢复');
      return intent;
    }
    if (event && options.notify) track(trackMigrationDelivery(event.delivery));
    return event;
  }
  function retryMigrationNotifications() {
    if (migrationRecoveryTask) return migrationRecoveryTask;
    if (clock() < nextMigrationRecoveryAt) return Promise.resolve();
    return track(trackMigrationDelivery(Promise.resolve().then(async () => {
      await intents?.recover(isDraining);
      if (!isDraining()) await groupMigration.retryPendingNotifications(migrationNotificationOptions());
    })));
  }
  return { retryMigrationNotifications, observeGroupMigration, trackMigrationDelivery };
}
module.exports = { createMigrationNotifications };

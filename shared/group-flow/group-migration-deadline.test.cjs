// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createMigrationStore } = require('./group-migration.cjs');
const update = { message: { chat: { id: -501, title: 'fixture' }, migrate_to_chat_id: -100501 } };
const key = { from: '-501', to: '-100501' };
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-deadline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logFile = path.join(dir, 'journal.jsonl'), clock = { now: 100000 };
  return { dir, logFile, clock, store: () => createMigrationStore({ logFile, now: () => clock.now }),
    rows: () => fs.readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse) };
}
const failure = (metadata) => Object.assign(new Error('synthetic 429'), metadata);

test('429 ms deadline remains pending and survives fresh process until exact full deadline', async (t) => {
  const f = fixture(t), ms = 3_000_000_000, error = failure({ status: 429, retryAfterMs: ms });
  await assert.rejects(f.store().handleUpdate(update, { notify: async () => { throw error; } }).delivery, (e) => e === error);
  const pending = f.store().pendingMigrations();
  assert.equal(pending.length, 1); assert.equal(pending[0].nextAttemptAt, f.clock.now + ms);
  const output = execFileSync(process.execPath, ['-e', `
    const {createMigrationStore}=require(process.argv[1]);let sends=0;
    const store=createMigrationStore({logFile:process.argv[2],now:()=>Number(process.argv[3])});
    store.retryPendingNotifications({notify:async()=>{sends++;}}).then(()=>{
      process.stdout.write(JSON.stringify({sends,pending:store.pendingMigrations().length}));
    }).catch(()=>{process.exitCode=1;});
  `, require.resolve('./group-migration.cjs'), f.logFile, String(f.clock.now)], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(output), { sends: 0, pending: 1 });
  f.clock.now = pending[0].nextAttemptAt - 1;
  let sends = 0;
  await f.store().retryPendingNotifications({ notify: async () => { sends++; } });
  assert.equal(sends, 0);
  f.clock.now++;
  await f.store().retryPendingNotifications({ notify: async () => { sends++; } });
  assert.equal(sends, 1); assert.equal(f.store().pendingMigrations().length, 0);
});

for (const [name, metadata, expected] of [
  ['seconds', { retryAfter: 3600 }, 3600000],
  ['raw parameters', { parameters: { retry_after: 7200 } }, 7200000],
  ['max metadata', { retryAfterMs: 300000, retryAfter: 3600 }, 3600000],
]) test(`explicit ${name} hint is persisted without a new retry default`, async (t) => {
  const f = fixture(t), error = failure(metadata);
  await assert.rejects(f.store().handleUpdate(update, { notify: () => { throw error; } }).delivery, (e) => e === error);
  assert.equal(f.store().pendingMigrations()[0].nextAttemptAt, 100000 + expected);
});

test('replayed update consults current durable deadline and neither sends nor extends it', async (t) => {
  const f = fixture(t); let calls = 0;
  const notify = async () => { calls++; throw failure({ retryAfterMs: 3600000 }); };
  await assert.rejects(f.store().handleUpdate(update, { notify }).delivery);
  const before = fs.readFileSync(f.logFile, 'utf8'); f.clock.now += 3000;
  assert.equal(await f.store().handleUpdate(update, { notify }).delivery, false);
  assert.equal(calls, 1); assert.equal(fs.readFileSync(f.logFile, 'utf8'), before);
});

test('a late 429 cannot revive an event another store already delivered', async (t) => {
  const f = fixture(t); let reject;
  const waiting = new Promise((_, no) => { reject = no; });
  const first = f.store().handleUpdate(update, { notify: () => waiting });
  await Promise.resolve();
  await f.store().retryPendingNotifications({ notify: async () => {} });
  const before = fs.readFileSync(f.logFile, 'utf8');
  reject(failure({ retryAfterMs: 3600000 })); await assert.rejects(first.delivery);
  assert.equal(f.store().pendingMigrations().length, 0);
  assert.equal(fs.readFileSync(f.logFile, 'utf8'), before);
});

test('concurrent late shorter 429 does not shorten a durable longer deadline', async (t) => {
  const f = fixture(t); let reject;
  const waiting = new Promise((_, no) => { reject = no; });
  const first = f.store().handleUpdate(update, { notify: () => waiting });
  await Promise.resolve();
  await assert.rejects(f.store().retryPendingNotifications({ notify: async () => { throw failure({ retryAfterMs: 7200000 }); } }));
  reject(failure({ retryAfterMs: 1000 })); await assert.rejects(first.delivery);
  assert.equal(f.store().pendingMigrations()[0].nextAttemptAt, 7300000);
});

test('old rows and ordinary errors retain immediate retry compatibility', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.logFile, JSON.stringify(key) + '\n');
  const error = new Error('synthetic offline'); const store = f.store();
  await assert.rejects(store.retryPendingNotifications({ notify: async () => { throw error; } }), (e) => e.errors[0] === error);
  assert.equal(f.rows().length, 1); assert.equal(store.pendingMigrations()[0].nextAttemptAt, undefined);
  let sent = 0; await store.retryPendingNotifications({ notify: async () => { sent++; } });
  await f.store().handleUpdate(update, { notify: async () => { sent++; } }).delivery;
  assert.equal(sent, 1); assert.equal(f.store().pendingMigrations().length, 0);
});

test('deadline append failure preserves original send error and only an in-process deadline', async (t) => {
  const f = fixture(t), store = f.store(), error = failure({ retryAfterMs: 3600000 });
  const disk = Object.assign(new Error('synthetic disk'), { code: 'EIO' });
  const original = fs.writeFileSync; let calls = 0;
  const first = store.handleUpdate(update, { notify: async () => {
    calls++; fs.writeFileSync = function (target, data, ...args) {
      if (typeof target === 'number' && String(data).includes('nextAttemptAt')) throw disk;
      return original.call(this, target, data, ...args);
    }; throw error;
  }, log(text) { if (text.includes('pending') || text.includes('persistence')) throw new Error('synthetic logger'); } });
  try { await assert.rejects(first.delivery, (e) => e === error); } finally { fs.writeFileSync = original; }
  assert.equal(error.deadlinePersistenceError, disk);
  assert.equal(f.rows().length, 1); assert.equal(f.rows()[0].notification, 'pending');
  await store.retryPendingNotifications({ notify: async () => { calls++; } });
  assert.equal(calls, 1, 'known wait survives only in the same store after failed persistence');
  assert.equal(f.store().pendingMigrations()[0].nextAttemptAt, undefined, 'no false durable guarantee');
});

test('future pending does not block another due notification', async (t) => {
  const f = fixture(t); const store = f.store();
  await assert.rejects(store.handleUpdate(update, { notify: async () => { throw failure({ retryAfterMs: 3600000 }); } }).delivery);
  store.recordMigration({ from: '-502', to: '-100502' });
  let sends = 0; await f.store().retryPendingNotifications({ notify: async () => { sends++; } });
  assert.equal(sends, 1); assert.equal(f.store().pendingMigrations().length, 1);
});

test('malformed persisted deadlines are observable corruption, not permission to send early', async (t) => {
  const f = fixture(t); fs.writeFileSync(f.logFile, JSON.stringify({ ...key, notification: 'pending', nextAttemptAt: 'bad' }) + '\n');
  await assert.rejects(f.store().retryPendingNotifications({ notify: () => assert.fail('must not send') }),
    (e) => e.code === 'GROUP_MIGRATION_LEDGER_CORRUPT');
});

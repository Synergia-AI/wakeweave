// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { createMemoryWorker } = require('../../../../apps/workers/agent-memory-worker.js');
const { OpenRouterClient } = require('../../../../apps/engine/composition/openrouter-client.js');
const { createLifecycle } = require('../../../../apps/engine/engine-lifecycle.js');
const { HelperQuotaRuntime } = require('../../../../providers/helpers/helper-quota-runtime.js');
const { HelperQuotaStore, PROBE_LEASE_MS } = require('../../../../providers/helpers/helper-quota-store.js');

function fixture(t) {
  const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'probe-stop-'));
  t.after(() => temp.remove());
  const file = path.join(temp.path, 'quota.sqlite3');
  let clock = 1;
  const now = () => clock;
  const logs = [];
  const helperQuota = new HelperQuotaRuntime({ file, now, account: (_, operation) => operation(),
    log: line => logs.push(line) });
  const station = helperQuota.register({
    model: 'fixture', provider: { url: 'https://quota.example.invalid/v1', apiKey: 'fixture' },
  });
  const store = new HelperQuotaStore(file, now);
  clock = store.disable(station);
  store.close();
  const backend = Object.assign(Object.create(OpenRouterClient.prototype), {
    helperQuota, memoryRuntimeRole: 'worker', log() {},
  });
  const heartbeat = { beginMaintenance() {}, getUnpublishedDraftRecovery() {}, stop() {} };
  const lifecycle = createLifecycle({ backend, getEngineApi: () => lifecycle, heartbeat,
    queueState: () => ({ running: false, pending: 0 }), log() {} });
  const worker = createMemoryWorker({ queue: { claimNext: () => null }, engine: lifecycle });
  const events = () => {
    const db = new DatabaseSync(file, { readOnly: true });
    try { return db.prepare('SELECT kind FROM helper_quota_events ORDER BY seq').all().map(row => row.kind); }
    finally { db.close(); }
  };
  return { file, now, advance: ms => { clock += ms; }, station, helperQuota, worker, events, backend, heartbeat, logs };
}

for (const [fault, diagnostic] of [
  ['写锁', /database is locked/],
  ['只读', /readonly database/],
  ['写满', /database or disk is full/],
]) {
  test(`SQLite ${fault}时仍取消传输并停止心跳、关闭引擎`, async t => {
    const f = fixture(t);
    const entered = Promise.withResolvers();
    const waiting = Promise.withResolvers();
    const stopHeartbeat = t.mock.method(f.heartbeat, 'stop');
    const closeBackend = t.mock.method(f.backend, 'close');
    t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
      entered.resolve(signal);
      return waiting.promise;
    });
    const db = new DatabaseSync(f.file);
    if (fault === '写满') {
      db.exec(`CREATE TABLE filled (bytes BLOB);
        CREATE TRIGGER fill_on_release AFTER INSERT ON helper_quota_events
        WHEN NEW.kind = 'probe_released' BEGIN INSERT INTO filled VALUES (zeroblob(1048576)); END;`);
      const claim = HelperQuotaStore.prototype.claimProbe;
      t.mock.method(HelperQuotaStore.prototype, 'claimProbe', function (station) {
        const ticket = claim.call(this, station);
        if (ticket && this.file === f.file) {
          const { page_count } = this.db.prepare('PRAGMA page_count').get();
          this.db.exec(`PRAGMA max_page_count=${page_count}`);
        }
        return ticket;
      });
    }
    const probe = f.helperQuota.track(f.helperQuota.probe());
    const signal = await entered.promise;
    const directory = path.dirname(f.file);
    if (fault === '写锁') db.exec('BEGIN IMMEDIATE');
    if (fault === '只读') fs.chmodSync(directory, 0o500);
    const started = performance.now();
    try {
      const stop = f.worker.close();
      const outcome = await stop.catch(error => error);
      t.diagnostic(`${fault} ${Math.round(performance.now() - started)} ms，取消=${signal.aborted}，心跳停止=${stopHeartbeat.mock.callCount()}，引擎关闭=${closeBackend.mock.callCount()}`);
      assert.equal(signal.aborted, true, String(outcome));
      assert.equal(stopHeartbeat.mock.callCount(), 1);
      assert.equal(closeBackend.mock.callCount(), 1);
      assert.equal(outcome, true);
      assert.ok(performance.now() - started < 5750);
      assert.match(f.logs.join('\n'), diagnostic);
      assert.match(f.logs.join('\n'), /租约将走既有失主恢复/);
      assert.deepEqual(f.events(), ['quota_disabled', 'probe_started']);
    } finally {
      if (fault === '写锁') db.exec('ROLLBACK');
      if (fault === '只读') fs.chmodSync(directory, 0o700);
      db.close();
      waiting.resolve(response());
      await probe;
    }
    const replacement = new HelperQuotaStore(f.file, f.now);
    try {
      assert.equal(replacement.claimProbe(f.station), null);
      f.advance(PROBE_LEASE_MS);
      assert.equal(replacement.claimProbe(f.station), null);
      assert.equal(replacement.admission(f.station).until, f.now() + 15 * 60_000);
      assert.deepEqual(f.events(), ['quota_disabled', 'probe_started', 'probe_owner_lost']);
    } finally { replacement.close(); }
  });
}

const responseBody = JSON.stringify({ choices: [{ message: { content: 'OK' } }] });
const response = () => new Response(responseBody);

test('SQLite 写锁在停机期限内释放时，归还原租约后另一连接可立即接手', async t => {
  const f = fixture(t);
  const entered = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
    entered.resolve(signal);
    return waiting.promise;
  });
  const probe = f.helperQuota.track(f.helperQuota.probe());
  const signal = await entered.promise;
  const db = new DatabaseSync(f.file);
  db.exec('BEGIN IMMEDIATE');
  const release = setTimeout(() => db.exec('ROLLBACK'), 150);
  try {
    const stopping = f.worker.close();
    await new Promise(setImmediate);
    assert.equal(signal.aborted, true);
    assert.equal(await stopping, true);
    assert.deepEqual(f.events(), ['quota_disabled', 'probe_started', 'probe_released']);
    const replacement = new HelperQuotaStore(f.file, f.now);
    try { assert.ok(replacement.claimProbe(f.station)); }
    finally { replacement.close(); }
    assert.match(f.logs.join('\n'), /database is locked/);
    assert.doesNotMatch(f.logs.join('\n'), /租约将走既有失主恢复/);
  } finally {
    clearTimeout(release);
    db.close();
    waiting.resolve(response());
    await probe;
  }
});

test('已收齐的额度探测在 SQLite 提交恢复结果', async t => {
  const f = fixture(t);
  t.mock.method(globalThis, 'fetch', async () => response());
  await f.helperQuota.track(f.helperQuota.probe());
  assert.equal(await f.worker.close(), true);
  const reopened = new HelperQuotaStore(f.file, f.now);
  try { assert.equal(reopened.admission(f.station).allowed, true); }
  finally { reopened.close(); }
  assert.deepEqual(f.events(), ['quota_disabled', 'probe_started', 'probe_recovered']);
});

for (const phase of ['headers', 'body']) {
  test(`额度探测等 ${phase} 时停机，立即归还带代次的 SQLite 租约`, async t => {
    const f = fixture(t);
    const entered = Promise.withResolvers();
    const waiting = Promise.withResolvers();
    let signal;
    t.mock.method(globalThis, 'fetch', async (_, init) => {
      signal = init.signal;
      if (phase === 'body') return { ok: true, text() { entered.resolve(); return waiting.promise; } };
      entered.resolve();
      return waiting.promise;
    });
    const probe = f.helperQuota.track(f.helperQuota.probe());
    const answer = () => waiting.resolve(phase === 'body' ? responseBody : response());
    try {
      await entered.promise;
      assert.deepEqual(f.events(), ['quota_disabled', 'probe_started']);
      assert.equal(await f.worker.close(), true, '独立探测不能借走 worker 的整个停机预算');
      assert.equal(signal.aborted, true);
      await probe;
      assert.deepEqual(f.events(), ['quota_disabled', 'probe_started', 'probe_released']);
      const reopened = new HelperQuotaStore(f.file, f.now);
      try {
        const replacement = reopened.claimProbe(f.station);
        assert.ok(replacement, '同一时刻即可接手，无须等租约或额外退避');
        answer();
        await new Promise(setImmediate);
        assert.equal(reopened.finishProbe(f.station, replacement, true), true);
        assert.equal(reopened.admission(f.station).allowed, true);
      } finally { reopened.close(); }
      assert.deepEqual(f.events(), ['quota_disabled', 'probe_started', 'probe_released', 'probe_started', 'probe_recovered']);
    } finally {
      // 负例故意不取消探测，断言失败时让原探测走完，避免测试进程一直排空。
      answer();
      await probe;
    }
  });
}

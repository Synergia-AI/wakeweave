// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { fixture, seed, read, body } = require('./relay-recovery-fixture.cjs');

const candidate = process.env.RELAY_TEST_TREE || path.resolve(__dirname, '../../../..');
const compat = process.env.ROLLBACK_SETTLEMENT_DIR;
const live = process.env.LIVE_SETTLEMENT_DIR;
const childSetup = [];

function setup(t, tree = candidate) {
  const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'relay-retry-'));
  t.after(() => temp.remove());
  return { root: temp.path, f: fixture(tree, temp.path), source: fixture(candidate, temp.path) };
}

function inject(t, method, match, code, times = 1) {
  const original = fs[method];
  let failed = 0;
  const mock = t.mock.method(fs, method, (...args) => {
    if (failed < times && match(...args)) {
      failed++;
      throw Object.assign(new Error('单次磁盘故障'), { code });
    }
    return original(...args);
  });
  return () => { mock.mock.restore(); assert.equal(failed, times); };
}

function phaseWrite(phase) {
  return (file, bytes) => typeof file === 'string' && file.includes(`${path.sep}running${path.sep}`)
    && typeof bytes === 'string' && bytes.includes(`"relaySettlement":{"phase":"${phase}"`);
}

function advance(t, f, job) {
  const record = read(job.at(f.queue.pendingDir));
  assert.ok(record.availableAt > Date.now());
  assert.equal(f.queue.claimNext(), null);
  t.mock.method(Date, 'now', () => record.availableAt + 1);
}

for (const [kind, method, code] of [
  ['staged', 'openSync', 'EIO'],
  ['formal', 'openSync', 'EIO'],
  ['selected', 'writeFileSync', 'ENOSPC'],
]) {
  test(`${kind} ${code} 自动重领同一结算租约`, async t => {
    const { f, source } = setup(t);
    const job = await seed(source, kind === 'staged' ? 'staged' : 'formal');
    const reply = kind === 'staged' ? job.staged : job.formal;
    const fired = inject(t, method, kind === 'selected' ? phaseWrite(kind) : file => file === reply, code);
    await f.worker().tick();
    fired();
    assert.ok(fs.existsSync(job.request));
    assert.equal(fs.readFileSync(reply, 'utf8'), job.reply);
    assert.equal(fs.existsSync(job.at(f.queue.failedDir)), false);
    assert.equal(read(job.at(f.queue.pendingDir)).attempts, 6);
    assert.ok(fs.readFileSync(f.logs, 'utf8').includes(code));
    advance(t, f, job);
    await f.worker().tick();
    const pending = read(job.at(f.queue.pendingDir));
    assert.equal(pending.progress.stage, 'snapshot');
    await f.worker().tick();
    assert.equal(read(job.at(f.queue.doneDir)).result.snapshot.status, 'written');
    assert.equal(fs.readFileSync(f.business, 'utf8'), body + '\n');
    assert.ok(fs.existsSync(job.request));
    assert.match(fs.readFileSync(f.logs, 'utf8'), /attempt=6 pid=/);
  });
}

function businessWorker(tree, root, afterCard = () => {}) {
  const f = fixture(tree, root);
  const { createMemoryWorker } = f.load('apps/workers/agent-memory-worker.js');
  const { processMemoryStage } = f.load('memory/worker/memory-worker-stages.js');
  const { MemoryCardStore } = f.load('memory/cards/period/memory-card-store.js');
  const { MemoryCardManager } = f.load('memory/cards/period/memory-card-manager.js');
  const store = new MemoryCardStore({ directory: f.business, log() {} });
  const period = { key: '2026-08-01', startAt: '2026-08-01T00:00:00Z', endAt: '2026-08-02T00:00:00Z' };
  const manager = Object.create(MemoryCardManager.prototype);
  Object.assign(manager, { store, autoGenerate: true, now: () => new Date(period.endAt),
    sources: () => [], _settleDay: async () => {
      if (store.latestCard('day', period.key)) return { status: 'idle' };
      const result = await f.writer()([{ role: 'user', content: '离线补写材料' }]);
      const saved = store.appendCardWithHubCandidate({ cardType: 'day', period,
        sourceIds: ['source-fixture'], content: result.choices[0].message.content });
      await afterCard();
      return { status: 'generated', card: saved.card };
    } });
  const worker = createMemoryWorker({ queue: f.queue, log: line => fs.appendFileSync(f.logs, line + '\n'),
    engine: { processMemoryWorkerJob: (job, controls) => processMemoryStage({ job, ...controls, backend: {
      maintainMemoryCards: options => manager.maintainOne(options),
      writeMemoryContextSnapshot() {
        fs.writeFileSync(path.join(root, 'snapshot'), store.latestCard('day', period.key).content, { flush: true });
        return { status: 'written' };
      },
    } }) } });
  return { ...f, worker, store };
}

function crash(tree, root, point = 'after-card') {
  const child = spawnSync(process.execPath, [...childSetup, __filename, '--crash', tree, root, point],
    { encoding: 'utf8', timeout: 10_000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr || child.error?.message);
}

async function assertBusiness(f, job, root) {
  for (let i = 0; i < 3; i++) await f.worker.tick();
  const done = read(job.at(f.queue.doneDir));
  assert.equal(done.result.snapshot.status, 'written');
  assert.equal(done.result.organized.cardResults[0].cardId, f.store.cards()[0].id);
  assert.equal(f.store.cards().length, 1);
  assert.equal(fs.readFileSync(path.join(root, 'snapshot'), 'utf8'), body);
  const wake = done.result.organized.rolloverJob;
  assert.ok(wake.availableAt);
  assert.equal(read(path.join(f.queue.pendingDir, wake.jobId + '.json')).availableAt, Date.parse(wake.availableAt));
  assert.equal(fs.readFileSync(f.logs, 'utf8').match(/ 投递 kind=/g)?.length, 1);
}

if (process.argv[2] === '--crash') {
  const kill = () => process.kill(process.pid, 'SIGKILL');
  const onJournal = process.argv[5] === 'journal';
  const f = businessWorker(process.argv[3], process.argv[4], onJournal ? undefined : kill);
  if (onJournal) {
    const open = fs.openSync;
    let journal;
    fs.openSync = (file, flag, ...options) => {
      const descriptor = open(file, flag, ...options);
      if (file === f.store.cardsFile && flag === 'a+') journal = descriptor;
      return descriptor;
    };
    const sync = fs.fsyncSync;
    fs.fsyncSync = descriptor => {
      sync(descriptor);
      if (descriptor === journal) kill();
    };
  }
  f.worker.tick()
    .catch(error => { console.error(error); process.exitCode = 1; });
} else {
  test('落卡后强杀，恢复快照及换日唤醒', async t => {
    const { root, source } = setup(t);
    const job = await seed(source);
    crash(candidate, root);
    const f = businessWorker(candidate, root);
    assert.equal(read(job.at(f.queue.runningDir)).relaySettlement.phase, 'selected');
    assert.equal(f.store.cards().length, 1);
    assert.equal(f.queue.recoverAllRunning(), 1);
    await assertBusiness(f, job, root);
  });

  test('原卡追加后强杀，补覆盖与 Hub 候选', async t => {
    const { root, source } = setup(t);
    const job = await seed(source);
    crash(candidate, root, 'journal');
    const f = businessWorker(candidate, root);
    assert.equal(fs.existsSync(f.store.hubCandidatesFile), false);
    assert.equal(f.store.coverageEvents().length, 0);
    assert.equal(f.queue.recoverAllRunning(), 1);
    await assertBusiness(f, job, root);
    const [card] = f.store.cards();
    assert.equal(f.store.latestCoverage('day', card.period.key).cardId, card.id);
    assert.match(fs.readFileSync(f.store.hubCandidatesFile, 'utf8'), /"type":"hub-candidate"/);
  });

  test('写 committed 一次 EIO，不等待租约过期', async t => {
    const { root, source } = setup(t);
    const job = await seed(source);
    const f = businessWorker(candidate, root);
    const fired = inject(t, 'writeFileSync', phaseWrite('committed'), 'EIO');
    await f.worker.tick();
    fired();
    assert.equal(f.store.cards().length, 1);
    assert.equal(fs.existsSync(job.at(f.queue.runningDir)), false);
    assert.equal(read(job.at(f.queue.pendingDir)).attempts, 6);
    advance(t, f, job);
    await assertBusiness(f, job, root);
  });

  test('归还也发生 I/O 故障时保留 running 和两处错误码', async t => {
    const { f, source } = setup(t);
    const job = await seed(source);
    const readFailed = inject(t, 'openSync', file => file === job.staged, 'EIO');
    const releaseFailed = inject(t, 'renameSync', (from, to) =>
      from === job.at(f.queue.runningDir) && to === job.at(f.queue.pendingDir), 'ENOSPC');
    await assert.rejects(f.worker().tick(), { code: 'ENOSPC' });
    releaseFailed();
    readFailed();
    assert.equal(fs.existsSync(job.at(f.queue.pendingDir)), false);
    const running = read(job.at(f.queue.runningDir));
    assert.equal(running.attempts, 6);
    assert.equal(running.lastErrorCode, 'EIO');
    assert.match(fs.readFileSync(f.logs, 'utf8'), /EIO.*ENOSPC/);
    assert.ok(fs.existsSync(job.request));
    assert.equal(fs.readFileSync(job.staged, 'utf8'), job.reply);
  });

  test('候选落卡、兼容恢复阶段、候选写快照', {
    skip: !compat && '需要兼容归档',
  }, async t => {
    const { root, source } = setup(t);
    const job = await seed(source);
    crash(candidate, root);
    const rollback = businessWorker(compat, root);
    assert.equal(rollback.queue.recoverAllRunning(), 1);
    await rollback.worker.tick();
    assert.equal(read(job.at(rollback.queue.pendingDir)).progress.stage, 'snapshot');
    await assertBusiness(businessWorker(candidate, root), job, root);
  });

  test('兼容 worker 停机到点归还暂停的结算', {
    skip: !compat && '需要兼容归档',
  }, async t => {
    const { root, source } = setup(t, compat);
    const job = await seed(source);
    const enter = Promise.withResolvers();
    const paused = Promise.withResolvers();
    const f = businessWorker(compat, root, () => { enter.resolve(); return paused.promise; });
    const { worker } = f;
    const tick = worker.tick();
    try {
      await enter.promise;
      const close = worker.close();
      assert.equal(await Promise.race([close, delay(5300, '未退出', { ref: false })]), true);
      assert.equal(fs.existsSync(job.at(f.queue.runningDir)), false);
      assert.equal(read(job.at(f.queue.pendingDir)).attempts, 6);
      assert.ok(fs.existsSync(job.request));
    } finally {
      paused.resolve();
      await tick;
      await worker.close();
    }
    assert.equal(read(job.at(f.queue.pendingDir)).relaySettlement.phase, 'selected');
    await assertBusiness(businessWorker(candidate, root), job, root);
  });

  test('兼容 worker 的普通 Sol 等待在模型边界归还', {
    skip: !compat && '需要兼容归档',
  }, async t => {
    const { f } = setup(t, compat);
    fs.mkdirSync(f.requests, { recursive: true });
    fs.mkdirSync(f.responses, { recursive: true });
    const { createMemoryWorker } = f.load('apps/workers/agent-memory-worker.js');
    const { jobId } = f.queue.enqueue({ type: 'card-maintenance', idempotencyKey: '普通停机' });
    const entered = Promise.withResolvers();
    const stopped = Promise.withResolvers();
    const worker = createMemoryWorker({ queue: f.queue, log() {}, engine: {
      processMemoryWorkerJob: () => f.writer({ sleep: () => { entered.resolve(); return stopped.promise; } })([]),
    } });
    void worker.tick();
    await entered.promise;
    try {
      assert.equal(await Promise.race([worker.close(), delay(1000, '未退出', { ref: false })]), true);
      const pending = read(path.join(f.queue.pendingDir, jobId + '.json'));
      assert.equal(pending.attempts, 0);
      assert.equal(fs.readdirSync(f.queue.runningDir).length, 0);
      assert.equal(fs.readdirSync(f.requests).length, 1);
    } finally {
      stopped.resolve();
    }
  });

  test('独立 runner 旧代丢掉暂存件，新代保留冲突原件', {
    skip: !(compat && live) && '需要现役和兼容归档',
  }, async t => {
    for (const [tree, keeps] of [[live, false], [candidate, true], [compat, true]]) {
      const { root, source } = setup(t);
      const job = await seed(source);
      fs.writeFileSync(job.formal, '{');
      const installed = path.join(root, 'runner');
      fs.mkdirSync(installed);
      const scripts = path.join(tree, 'services/sol-runner');
      const script = fs.readdirSync(scripts).find(name => name.endsWith('-sol-runner.js'));
      fs.copyFileSync(path.join(scripts, script), path.join(installed, 'runner.js'));
      fs.writeFileSync(path.join(installed, 'deploy-profile.cjs'), `module.exports = ${JSON.stringify({
        runtime: installed, home: installed, breakerSource: path.join(installed, '不存在的离线配置'),
      })};\n`);
      const previous = process.env.SOL_RUNNER_CLIENTS;
      process.env.SOL_RUNNER_CLIENTS = `tester:${path.dirname(source.requests)}`;
      const open = fs.readFileSync;
      const account = t.mock.method(fs, 'readFileSync', (file, ...args) => file === '/etc/passwd'
        ? `tester:x:${process.getuid()}:${process.getgid()}::/synthetic:/synthetic\n`
        : open(file, ...args));
      try {
        const { handle, CLIENTS } = require(path.join(installed, 'runner.js'));
        handle(path.basename(job.formal), CLIENTS[0]);
      } finally {
        account.mock.restore();
        if (previous === undefined) delete process.env.SOL_RUNNER_CLIENTS;
        else process.env.SOL_RUNNER_CLIENTS = previous;
      }
      assert.equal(fs.existsSync(job.staged), keeps);
      assert.equal(fs.existsSync(job.request), keeps);
      assert.equal(fs.readFileSync(job.formal, 'utf8'), '{');
    }
  });
}

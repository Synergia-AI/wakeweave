// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { fixture, seed, read, body } = require('./relay-recovery-fixture.cjs');

const candidate = path.resolve(__dirname, '../../../..');
const compat = process.env.ROLLBACK_SETTLEMENT_DIR;
const childSetup = [];

function setup(t) {
  const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'relay-recovery-'));
  t.after(() => temp.remove());
  return { root: temp.path, f: fixture(candidate, temp.path) };
}

function crash(root, point, formal, tree = candidate) {
  const child = spawnSync(process.execPath, [...childSetup,
    require.resolve('./relay-recovery-fixture.cjs'), tree, root, point, formal],
  { encoding: 'utf8', timeout: 10_000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr || child.error?.message);
}

async function assertSettled(f, seeded) {
  await f.worker().tick();
  assert.equal(read(seeded.at(f.queue.doneDir)).result.snapshot.status, 'written');
  assert.equal(fs.readFileSync(f.business, 'utf8'), body + '\n');
  assert.equal(fs.readFileSync(f.logs, 'utf8').match(/ 投递 kind=/g)?.length, 1);
}

for (const point of ['claimed', 'published', 'before-save', 'saved', 'before-card', 'committed']) {
  test(`强杀后续接 ${point}`, async t => {
    const { root, f } = setup(t);
    const seeded = await seed(f);
    crash(root, point, seeded.formal);
    assert.equal(read(seeded.at(f.queue.runningDir)).attempts, 6);
    assert.equal(f.queue.recoverAllRunning(), 1);
    await f.worker().tick();
    await assertSettled(f, seeded);
  });
}

for (const [kind, invalid] of [
  ['半截', () => '{'],
  ['错号', () => JSON.stringify({ id: 'b'.repeat(32), ok: true, text: body })],
  ['无正文', id => JSON.stringify({ id, ok: true })],
  ['正文冲突', id => JSON.stringify({ id, ok: true, text: '不同的正文' })],
]) {
  test(`${kind}的正式回包和完整暂存回包均保留`, async t => {
    const { f } = setup(t);
    const { id, request, formal, staged, reply } = await seed(f);
    const bytes = invalid(id);
    fs.writeFileSync(formal, bytes);
    const run = runner(t, f);
    run(path.basename(formal));
    assert.equal(fs.readFileSync(staged, 'utf8'), reply, 'runner 不清理冲突件');
    await f.worker().tick();
    assert.ok(fs.existsSync(request), '正式请求保留以供恢复');
    assert.equal(fs.readFileSync(staged, 'utf8'), reply);
    assert.equal(fs.readFileSync(formal, 'utf8'), bytes);
    assert.ok(fs.readFileSync(f.logs, 'utf8').includes(id));
    if (kind === '正文冲突') assert.equal(fs.readFileSync(f.business, 'utf8'), '不同的正文\n');
    else assert.equal(fs.existsSync(f.business), false);
  });
}

test('单独存在的坏正式件也保留请求', async t => {
  const { f } = setup(t);
  const seeded = await seed(f, 'formal');
  fs.writeFileSync(seeded.formal, '{');
  await f.worker().tick();
  assert.ok(fs.existsSync(seeded.request));
  assert.equal(fs.readFileSync(seeded.formal, 'utf8'), '{');
  assert.ok(fs.readFileSync(f.logs, 'utf8').includes(seeded.id));
});

function assertNoNewWriter(t, f) {
  let started = 0;
  t.mock.method(require('node:https'), 'request', () => {
    started += 1;
    assert.fail('本地结算发起了直连请求');
  });
  const { createApiCardCall } = f.load('providers/helpers/api-card-client.js');
  const { createFoldCardGenerator } = f.load('providers/helpers/card-provider-trace.js');
  const direct = createApiCardCall({ url: 'https://writer.example.invalid', key: 'fixture' });
  const fold = createFoldCardGenerator({ fold: async () => { started += 1; }, log() {} });
  return async () => {
    await assert.rejects(direct([]), { code: 'MEMORY_WORKER_ATTEMPTS_EXHAUSTED' });
    await assert.rejects(fold([]), { code: 'MEMORY_WORKER_ATTEMPTS_EXHAUSTED' });
    assert.equal(started, 0);
  };
}

test('已匹配回包也不打开备用写手', async t => {
  const { f } = setup(t);
  const seeded = await seed(f);
  await f.worker(undefined, assertNoNewWriter(t, f)).tick();
  await assertSettled(f, seeded);
});

for (const kind of ['formal', 'staged']) {
  test(`候选 → 兼容 → 候选 ${kind}`, {
    skip: !compat && '请给出回滚兼容树',
  }, async t => {
    const { root, f } = setup(t);
    const seeded = await seed(f, kind);
    const rollback = fixture(compat, root);
    await rollback.worker(undefined, assertNoNewWriter(t, rollback)).tick();
    await assertSettled(f, seeded);
  });
}

function runner(t, f) {
  const dir = path.join(path.dirname(f.requests), 'runner');
  fs.mkdirSync(dir);
  const source = path.join(candidate, 'services/sol-runner');
  const script = fs.readdirSync(source).find(name => name.endsWith('-sol-runner.js'));
  fs.copyFileSync(path.join(source, script), path.join(dir, script));
  const deployment = { runtime: dir, home: dir, breakerSource: path.join(dir, '不存在的离线配置') };
  fs.writeFileSync(path.join(dir, 'deploy-profile.cjs'), `module.exports = ${JSON.stringify(deployment)};\n`);
  const { SOL_RUNNER_CLIENTS } = process.env;
  process.env.SOL_RUNNER_CLIENTS = `tester:${path.dirname(f.requests)}`;
  try {
    const { handle, CLIENTS } = require(path.join(dir, script));
    const open = fs.readFileSync;
    t.mock.method(fs, 'readFileSync', (file, ...args) => file === '/etc/passwd'
      ? `tester:x:${process.getuid()}:${process.getgid()}::/synthetic:/synthetic\n`
      : open(file, ...args));
    return name => {
      const log = t.mock.method(console, 'log', line => fs.appendFileSync(f.logs, line + '\n'));
      try { handle(name, CLIENTS[0]); }
      finally { log.mock.restore(); }
    };
  } finally {
    if (SOL_RUNNER_CLIENTS === undefined) delete process.env.SOL_RUNNER_CLIENTS;
    else process.env.SOL_RUNNER_CLIENTS = SOL_RUNNER_CLIENTS;
  }
}

test('盘面只剩耐久回包时仍能恢复同一张卡', async t => {
  const { root, f } = setup(t);
  const seeded = await seed(f);
  crash(root, 'before-card', seeded.formal);
  const running = read(seeded.at(f.queue.runningDir));
  const [record] = Object.values(running.cardWriterResume);
  assert.equal(record.state.reply, seeded.reply);
  // 模拟接手上一版已完成文件清理的盘面。
  for (const file of [seeded.request, seeded.staged, seeded.formal]) {
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
  assert.equal(f.queue.recoverAllRunning(), 1);
  await f.worker().tick();
  await assertSettled(f, seeded);
});

test('同一截面连续三次中止后归档并保全证据', async t => {
  const { root, f } = setup(t);
  const seeded = await seed(f);
  for (const attempt of [6, 7, 8]) {
    crash(root, 'before-card', seeded.formal);
    assert.equal(read(seeded.at(f.queue.runningDir)).attempts, attempt);
    assert.equal(f.queue.recoverAllRunning(), 1);
  }
  await f.worker().tick();
  const failed = read(seeded.at(f.queue.failedDir));
  assert.equal(failed.attempts, 9);
  assert.match(failed.error, /本地结算已领取 3 次/);
  assert.equal(Object.values(failed.cardWriterResume)[0].state.reply, seeded.reply);
  assert.ok(fs.existsSync(seeded.request));
  assert.equal(fs.readFileSync(seeded.staged, 'utf8'), seeded.reply);
  assert.equal(fs.readFileSync(seeded.formal, 'utf8'), seeded.reply);
  assert.ok(fs.existsSync(seeded.formal + '.retain'), '旧回包清理也须保留失败证据');
  assert.equal(fs.existsSync(f.business), false);
  assert.equal(fs.readFileSync(f.logs, 'utf8').match(/ 投递 kind=/g)?.length, 1);
  assert.equal(f.queue.enqueue({ type: 'card-maintenance', idempotencyKey: seeded.idempotencyKey }).duplicate, true);
});

for (const first of ['runner', 'worker']) {
  test(`${first} 在双方公布同一份回包时抢先`, async t => {
    const { f } = setup(t);
    const seeded = await seed(f);
    const run = runner(t, f);
    const name = path.basename(seeded.formal);
    const worker = f.worker();
    const link = fs.linkSync;
    let raced = false;
    let tick;
    t.mock.method(fs, 'linkSync', (from, to) => {
      if (!raced && from === seeded.staged && to === seeded.formal) {
        raced = true;
        if (first === 'runner') run(name);
        else tick = worker.tick();
      }
      return link(from, to);
    });
    if (first === 'runner') await worker.tick();
    else { run(name); await tick; }
    assert.ok(raced);
    await assertSettled(f, seeded);
    for (const file of [seeded.request, seeded.staged, seeded.formal]) assert.equal(fs.existsSync(file), false);
  });
}

test('阶段提交后发现正式件已变化时保全证据', async t => {
  const { f } = setup(t);
  const seeded = await seed(f);
  const changed = JSON.stringify({ id: seeded.id, ok: true, text: '提交后出现的不同正文' });
  const commit = f.queue.checkpoint.bind(f.queue);
  t.mock.method(f.queue, 'checkpoint', (...args) => {
    commit(...args);
    const other = seeded.formal + '.fixture';
    fs.writeFileSync(other, changed);
    fs.renameSync(other, seeded.formal);
  });
  await f.worker().tick();
  await assertSettled(f, seeded);
  assert.equal(fs.readFileSync(seeded.staged, 'utf8'), seeded.reply);
  assert.equal(fs.readFileSync(seeded.formal, 'utf8'), changed);
  assert.ok(fs.existsSync(seeded.request));
  assert.ok(fs.readFileSync(f.logs, 'utf8').includes(seeded.id));
});

test('候选已固定的结算由兼容 worker 恢复并前滚', {
  skip: !compat && '请给出回滚兼容树',
}, async t => {
  const { root, f } = setup(t);
  const seeded = await seed(f);
  crash(root, 'saved', seeded.formal);
  const rollback = fixture(compat, root);
  assert.equal(rollback.queue.recoverAllRunning(), 1);
  await rollback.worker().tick();
  await assertSettled(f, seeded);
});

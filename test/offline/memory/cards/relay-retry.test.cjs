// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createSolCardCall } = require('../../../../providers/helpers/sol-card-client.js');
const { createMemoryWorker } = require('../../../../apps/workers/agent-memory-worker.js');
const { acquireInstanceLock } = require('../../../../core/durable/instance-lock.js');
const { MemoryWorkerQueue, atomicWrite } = require('../../../../memory/worker/memory-worker-queue.js');
const { withCardWriterResume } = require('../../../../core/transport/card-writer-resume.js');
const { processMemoryStage } = require('../../../../memory/worker/memory-worker-stages.js');
const { finishDayFromDetailed } = require('../../../../memory/cards/period/memory-card-day-composition.js');
const { chainCardWriters } = require('../../../../memory/cards/period/memory-card-writers.js');
const { HistoryFoldCycle } = require('../../../../memory/fold/history-fold-cycle.js');

const messages = [{ role: 'user', content: '合成写卡输入' }];
const body = '合成中继回包';
const success = text => JSON.stringify({ ok: true, text });
const content = result => result.choices[0].message.content;
const ioError = (code = 'EIO') => Object.assign(new Error('合成文件系统错误'), { code });
const jobFiles = directory => fs.readdirSync(directory).filter(name => /^[a-f0-9]{64}\.json$/.test(name));

function fixture(t) {
  const root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'relay-review-'));
  t.after(() => root.remove());
  const queue = new MemoryWorkerQueue({ directory: path.join(root.path, 'queue') });
  const baseDir = path.join(root.path, 'relay');
  const requests = path.join(baseDir, 'requests');
  const responses = path.join(baseDir, 'responses');
  fs.mkdirSync(requests, { recursive: true });
  fs.mkdirSync(responses);
  let now = Date.parse('2026-12-02T04:00:00.000Z');
  t.mock.method(Date, 'now', () => now);
  const advance = ms => { now += ms; };
  const logs = [];
  const log = line => logs.push(line);
  const worker = processMemoryWorkerJob => createMemoryWorker({ queue, engine: { processMemoryWorkerJob }, log });
  const published = [];
  function runner(result) {
    const [name] = fs.readdirSync(requests);
    assert.match(name, /^[a-f0-9]{32}\.json$/);
    fs.renameSync(path.join(requests, name), path.join(baseDir, name));
    published.push(name);
    const file = path.join(responses, name);
    if (result !== undefined) fs.writeFileSync(file, result);
    return file;
  }
  const writer = (sleep, timeoutMs = 20) => createSolCardCall({ baseDir, timeoutMs, pollMs: 5, log,
    async sleep(ms) { advance(ms); sleep?.(); } });
  const read = (directory, name) => JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
  const finish = jobId => read(queue.doneDir, jobId + '.json');
  const pending = () => jobFiles(queue.pendingDir).map(name => read(queue.pendingDir, name));
  return { queue, worker, log, logs, writer, runner, published, finish, pending, advance, baseDir, requests, responses };
}

function failReplyRead(t, selectFile, codes) {
  const read = fs.readFileSync;
  const injected = [];
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === selectFile() && injected.length < codes.length) {
      const code = codes[injected.length];
      injected.push(code);
      throw ioError(code);
    }
    return read(file, ...args);
  });
  return injected;
}

function failPublishedSync(t, f) {
  const open = fs.openSync;
  const sync = fs.fsyncSync;
  const requestFds = new Set();
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = open(file, ...args);
    if (file === f.requests) requestFds.add(fd);
    else requestFds.delete(fd);
    return fd;
  });
  t.mock.method(fs, 'fsyncSync', fd => {
    if (requestFds.has(fd) && fs.readdirSync(f.requests).some(name => /^[a-f0-9]{32}\.json$/.test(name))) {
      f.runner();
      throw ioError();
    }
    return sync(fd);
  });
}

test('简要版压缩遇一次读错，真任务仍使用原编号返回的压缩稿', async t => {
  const f = fixture(t);
  const text = '压'.repeat(800);
  let compression;
  const faults = failReplyRead(t, () => compression, ['EIO']);
  const write = f.writer(() => {
    if (!fs.readdirSync(f.requests).length) return;
    if (!f.published.length) f.runner(success('长'.repeat(4080)));
    else compression = f.runner(success(text));
  });
  let brief;
  const backend = {
    history: {},
    async maintainMemoryCards() {
      brief = await finishDayFromDetailed({
        policy: {}, invokeSolCardWriter: write, store: { directory: f.baseDir }, invokeLog: f.log,
        _writeDetailedDay: () => ({ relativePath: 'detail.md' }),
        _completeGeneratedCard: async (parts, meta, label, writer) => ({ text: content(await writer(parts, meta)), routes: [] }),
      }, { detailed: { content: body, generationRoutes: [] }, dayKey: '2026-12-01',
        period: { key: '2026-12-01' }, daySources: [], sourceIds: [] });
      return { status: 'no-work' };
    },
    writeMemoryContextSnapshot: () => ({ status: 'written' }),
  };
  const task = f.queue.enqueue({ type: 'card-maintenance' });
  const worker = f.worker((job, ports) => processMemoryStage({ job, backend, ...ports }));
  await worker.tick();
  await worker.tick();
  assert.deepEqual(faults, ['EIO']);
  assert.equal(f.published.length, 2);
  assert.equal(f.finish(task.jobId).result.snapshot.status, 'written');
  assert.equal(brief.content.slice(-text.length), text);
  assert.equal(fs.existsSync(compression), false);
});

test('唯一换日的目录同步失败且中继无回包，备用写手完成后继续排下一天', async t => {
  const f = fixture(t);
  failPublishedSync(t, f);
  const fallback = [];
  const chain = chainCardWriters([f.writer(), () => { fallback.push(Date.now()); return body; }], () => {});
  let selected = 0;
  const backend = {
    history: {},
    hasMemoryFoldCommit: () => false,
    runMemoryFoldOnce: async () => ({ status: 'idle', rounds: [] }),
    async maintainMemoryCards() {
      if (++selected > 1) assert.equal(await chain(messages), body);
      return { status: 'no-work' };
    },
    writeMemoryContextSnapshot: () => ({ status: 'written' }),
  };
  const worker = f.worker((job, ports) => processMemoryStage({ job, backend, ...ports }));
  f.queue.enqueue({ type: 'card-maintenance' });
  await worker.tick();
  await worker.tick();
  for (let day = 0; day < 2; day++) {
    const [rollover] = f.pending();
    assert.match(rollover?.idempotencyKey, /^card-rollover:/);
    f.advance(rollover.availableAt - Date.now());
    await worker.tick();
    await worker.tick();
    assert.ok(jobFiles(f.queue.doneDir).includes(rollover.jobId + '.json'), f.logs.join('\n'));
    assert.equal(f.finish(rollover.jobId).result.snapshot.status, 'written');
    assert.ok(f.pending()[0].availableAt > Date.now());
  }
  assert.equal(fallback.length, 2);
  assert.equal(f.published.length, 2);
  assert.equal(f.pending().length, 1);
  assert.ok(f.logs.some(line => line.includes('可能重复')));
  const { jobId } = f.queue.enqueue({ type: 'snapshot' });
  await worker.tick();
  await worker.tick();
  assert.equal(f.finish(jobId).result.snapshot.status, 'written');
});

test('回包已保存时，回收标记写入故障不影响业务结算', async t => {
  const f = fixture(t);
  const write = fs.writeFileSync;
  let markerAttempts = 0;
  t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    if (typeof file === 'string' && path.basename(file).startsWith('.collected-')) {
      markerAttempts++;
      throw ioError();
    }
    return write(file, ...args);
  });
  let response;
  let savedBeforeRemoval = false;
  const persist = f.queue.persistCardWriterResume.bind(f.queue);
  t.mock.method(f.queue, 'persistCardWriterResume', (job, records) => {
    persist(job, records);
    if (response) {
      const lease = JSON.parse(fs.readFileSync(job._file, 'utf8'));
      savedBeforeRemoval = fs.existsSync(response)
        && Object.values(lease.cardWriterResume).some(record => record.state?.reply === success(body));
    }
  });
  const writer = f.writer(() => { response = f.runner(success(body)); });
  const worker = f.worker(async () => content(await writer(messages)));
  const { jobId } = f.queue.enqueue({ type: 'card-maintenance' });
  await worker.tick();
  assert.equal(savedBeforeRemoval, true);
  assert.equal(markerAttempts, 0, f.logs.join('\n'));
  assert.equal(f.finish(jobId).result, body);
  assert.equal(f.published.length, 1);
  assert.equal(fs.existsSync(response), false);
});

test('领取短锁被占用时主动折叠仍能耐久入队', async t => {
  const f = fixture(t);
  const lock = acquireInstanceLock(path.join(f.queue.directory, 'claim.lock'));
  let settled;
  try {
    const cycle = new HistoryFoldCycle({
      foldExecutionMode: 'external', log: f.log,
      onFoldRequested: info => f.queue.enqueue({ ...info, type: 'fold-request' }),
    }, {
      _mutateState: async run => run({}).value,
      _causalKey: () => null,
      _foldPlan: () => ({ status: 'ready', toFold: [{ user: '原始提问', assistant: '原始回答', at: '2026-12-01' }] }),
    });
    cycle._requestBackgroundFold();
    settled = await Promise.allSettled([cycle.pendingTask]);
  } finally { lock.release(); }
  assert.equal(settled[0].status, 'fulfilled', f.logs.join('\n'));
  assert.equal(f.pending().length, 1);
  assert.equal(f.queue.claimNext().rounds[0].user, '原始提问');
});

test('瞬时读错退避后在当前任务内收妥，既不删错回包也不启用备用写手', async t => {
  const f = fixture(t);
  let file;
  const codes = ['EIO', 'EAGAIN', 'EINTR'];
  const faults = failReplyRead(t, () => file, codes);
  let fallback = 0;
  const writer = f.writer(() => {
    if (!file) file = f.runner(success(body));
    else assert.ok(fs.existsSync(file));
  }, 25);
  const chain = chainCardWriters([writer, () => { fallback++; return body; }], () => {});
  const { jobId } = f.queue.enqueue({ type: 'card-maintenance' });
  await f.worker(async () => content(await chain(messages))).tick();
  assert.deepEqual(faults, codes);
  assert.equal(fallback, 0);
  assert.equal(f.finish(jobId).result, body);
  assert.equal(fs.existsSync(file), false);
});

for (const kind of ['持续读错', '损坏的 JSON', '同名目录']) {
  test(`回包${kind}时普通回退并保留原件，晚到文件按两小时清理`, async t => {
    const f = fixture(t);
    let file;
    const watch = failReplyRead(t, () => file, kind === '持续读错' ? Array(9).fill('EIO') : []);
    const old = path.join(f.responses, 'b'.repeat(32) + '.json');
    const fresh = path.join(f.responses, 'c'.repeat(32) + '.json');
    const oldDirectory = path.join(f.responses, '1'.repeat(32) + '.json');
    fs.mkdirSync(oldDirectory);
    fs.writeFileSync(old, success(body));
    fs.writeFileSync(fresh, success(body));
    const staleTime = (Date.now() - 121 * 60_000) / 1000;
    for (const stale of [oldDirectory, old]) fs.utimesSync(stale, staleTime, staleTime);
    fs.utimesSync(fresh, Date.now() / 1000, Date.now() / 1000);
    const start = Date.now();
    const writer = f.writer(() => {
      if (file) return;
      file = f.runner(kind === '同名目录' ? undefined : '{');
      if (kind === '同名目录') fs.mkdirSync(file);
    });
    const chain = chainCardWriters([writer, () => '备用结果'], () => {});
    assert.equal(await chain(messages), '备用结果');
    assert.equal(Date.now() - start, kind === '持续读错' ? 20 : 5);
    assert.equal(watch.length, kind === '持续读错' ? 3 : 0);
    assert.ok(fs.existsSync(file));
    assert.ok(fs.existsSync(fresh));
    assert.ok(fs.statSync(oldDirectory).isDirectory());
    assert.equal(fs.existsSync(old), false);
  });
}

test('最后一轮恢复写入回包检查点失败时仍能完成，原回包留在盘上', async t => {
  const f = fixture(t);
  const { jobId } = f.queue.enqueue({ type: 'card-maintenance' });
  const original = f.queue.claimNext();
  let response;
  const persist = f.queue.persistCardWriterResume.bind(f.queue);
  const records = {};
  const interrupted = f.writer(() => { response = f.runner(success(body)); throw ioError(); });
  await assert.rejects(withCardWriterResume(records, () => persist(original, records), () => interrupted(messages)),
    { code: 'EIO' });
  assert.equal(f.queue.recoverAllRunning(), 1);
  atomicWrite(path.join(f.queue.pendingDir, jobId + '.json'), { ...f.pending()[0], attempts: 4 });
  const failures = [];
  t.mock.method(f.queue, 'persistCardWriterResume', (job, records) => {
    if (Object.values(records).some(record => record.state?.reply)) {
      failures.push(job.jobId);
      throw ioError();
    }
    return persist(job, records);
  });
  const writer = f.writer(() => assert.fail('原回包已在，继续使用已保存的原请求编号'));
  await f.worker(async () => content(await writer(messages))).tick();
  assert.deepEqual(failures, [jobId]);
  assert.equal(f.finish(jobId).result, body);
  assert.equal(f.finish(jobId).attempts, 5);
  assert.equal(fs.readFileSync(response, 'utf8'), success(body));
});

test('正式换名后目录同步失败仍查心跳，掉线立即退回备用写手', async t => {
  const f = fixture(t);
  failPublishedSync(t, f);
  const heartbeat = path.join(f.baseDir, 'heartbeat');
  fs.writeFileSync(heartbeat, String(Date.now()));
  const sleeps = [];
  const writer = createSolCardCall({ baseDir: f.baseDir, writerName: 'Opus', heartbeatMaxAgeMs: 6,
    pollMs: 5, timeoutMs: 30, log: f.log, async sleep(ms) { sleeps.push(ms); f.advance(ms); } });
  const chain = chainCardWriters([writer, () => body], f.log);
  assert.equal(await chain(messages), body);
  assert.deepEqual(sleeps, [5, 5]);
  assert.equal(f.published.length, 1);
  assert.match(f.logs.at(-1), /写手不在线/);
});

test('旧等待票据和回收标记留盘时，worker 正常完成且写盘可由兼容队列继续领取', async t => {
  const f = fixture(t);
  const { jobId } = f.queue.enqueue({ type: 'card-maintenance' });
  const legacyId = 'a'.repeat(32);
  const oldMarker = path.join(f.queue.directory, '.collected-' + legacyId);
  fs.writeFileSync(oldMarker, '');
  const file = path.join(f.queue.pendingDir, jobId + '.json');
  atomicWrite(file, { ...f.pending()[0], relayWait: true, cardWriterResume: { old: { state: {
    relayDir: f.baseDir, id: legacyId, timeoutMs: 20, pollMs: 5,
    publicationUncertain: true, replyReadDeferred: true, work: '旧占用',
  } } } });
  const writer = f.writer(() => f.runner(success(body)));
  const backend = { history: {}, writeMemoryContextSnapshot: () => ({ status: 'written' }),
    async maintainMemoryCards() {
      assert.equal(content(await writer(messages)), body);
      return { status: 'no-work' };
    },
  };
  const worker = f.worker((job, ports) => processMemoryStage({ job, backend, ...ports }));
  await worker.tick();
  assert.equal(f.published.length, 1);
  assert.notEqual(f.published[0], legacyId + '.json');
  assert.ok(fs.existsSync(oldMarker));
  const compatDir = process.env.ROLLBACK_COMPAT_DIR;
  const CompatibleQueue = compatDir
    ? require(path.join(compatDir, 'memory/worker/memory-worker-queue.js')).MemoryWorkerQueue : MemoryWorkerQueue;
  const pending = f.pending()[0];
  assert.equal(pending.progress.stage, 'snapshot');
  assert.equal(pending.relayWait, undefined);
  assert.equal(pending.cardWriterResume, undefined);
  const compat = new CompatibleQueue({ directory: f.queue.directory });
  const job = compat.claimNext();
  assert.equal(job.jobId, jobId);
  compat.complete(job, { compatible: true });
  assert.deepEqual(f.finish(jobId).result, { compatible: true });
});

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createMemoryWorker } = require('../../../../apps/workers/agent-memory-worker.js');
const { withCardWriterResume } = require('../../../../core/transport/card-writer-resume.js');
const { runMemoryModelIO } = require('../../../../core/transport/memory-model-stop.js');
const { MemoryWorkerQueue, atomicWrite } = require('../../../../memory/worker/memory-worker-queue.js');
const { processMemoryStage } = require('../../../../memory/worker/memory-worker-stages.js');
const { createSolCardCall } = require('../../../../providers/helpers/sol-card-client.js');
const { chainCardWriters } = require('../../../../memory/cards/period/memory-card-writers.js');

const messages = [{ role: 'user', content: '离线来源' }];
const body = '离线写卡结果';
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const syntheticIO = () => Object.assign(new Error('合成目录同步错误'), { code: 'EIO' });
const names = directory => fs.readdirSync(directory).filter(name => /^[a-f0-9]{32}\.json$/.test(name));

function fixture(t) {
  const root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'relay-review-'));
  t.after(() => root.remove());
  const relay = path.join(root.path, 'relay');
  const requests = path.join(relay, 'requests');
  const responses = path.join(relay, 'responses');
  fs.mkdirSync(requests, { recursive: true });
  fs.mkdirSync(responses);
  const queue = new MemoryWorkerQueue({ directory: path.join(root.path, 'queue') });
  const key = 'card-rollover:2026-12-03';
  const { jobId } = queue.enqueue({ type: 'card-maintenance', idempotencyKey: key });
  const at = dir => path.join(dir, jobId + '.json');
  const logs = [];
  const log = line => logs.push(line);
  const writer = options => createSolCardCall({ baseDir: relay, timeoutMs: 100, pollMs: 5, log, ...options });
  const content = result => result.choices[0].message.content;
  const worker = (backend, create = createMemoryWorker, store = queue, stage = processMemoryStage) => create({
    queue: store, log, engine: {
      processMemoryWorkerJob: (job, controls) => stage({ job, backend, ...controls }),
    },
  });
  const peek = () => {
    const [name] = names(requests);
    assert.ok(name, 'runner 可领取正式请求');
    return name;
  };
  const take = name => fs.renameSync(path.join(requests, name), path.join(relay, name));
  const reply = (name, value = { id: name.slice(0, -5), ok: true, text: body }) =>
    fs.writeFileSync(path.join(responses, name), JSON.stringify(value));
  return { queue, key, at, logs, log, writer, content, worker, requests, responses, peek, take, reply };
}

async function interruptAtFifthClaim(f, reply, { keepRequest = false } = {}) {
  const pending = f.at(f.queue.pendingDir);
  atomicWrite(pending, { ...read(pending), attempts: 4 });
  const prior = f.queue.claimNext();
  assert.equal(prior.attempts, 5);
  const records = {};
  let name;
  const writer = f.writer({ sleep: async () => {
    name = f.peek();
    f.take(name);
    reply?.(name);
    // 留下强杀时的 running 盘面，跳过 worker 的失败处理和停机归还。
    throw syntheticIO();
  } });
  await assert.rejects(withCardWriterResume(records, () => f.queue.persistCardWriterResume(prior, records),
    () => writer(messages)), { code: 'EIO' });
  if (keepRequest) {
    // Sol runner 在公布回包前保留正式请求，包括进程中止时。
    fs.renameSync(path.join(path.dirname(f.requests), name), path.join(f.requests, name));
  }
  assert.equal(read(prior._file).attempts, 5);
  assert.equal(f.queue.recoverAllRunning(), 1);
  return name;
}

for (const [kind, admitted, matched] of [
  ['只有暂存', true, true],
  ['暂存带标记', true, true],
  ['已有正式回包', true, true],
  ['无回包', false, false],
  ['半截暂存', false, false],
  ['尚未改名的完整临时文件', false, false],
  ['暂存编号不符', false, false],
  ['暂存缺少编号', false, false],
  ['暂存缺少正文', false, false],
  ['写手输入已变', true, false],
  ['runner 抢先改名', true, true],
  ['发布暂存失败', true, true],
  ['保存检查点失败', true, true],
]) {
  test(`${kind}`, async t => {
    const f = fixture(t);
    const name = await interruptAtFifthClaim(f, name => {
      if (kind === '无回包') return;
      const dest = path.join(f.responses, name);
      const stage = dest + '.ready';
      const response = { id: name.slice(0, -5), ok: true, text: body };
      if (kind === '暂存编号不符') response.id = 'b'.repeat(32);
      if (kind === '暂存缺少编号') delete response.id;
      if (kind === '暂存缺少正文') delete response.text;
      if (kind === '半截暂存') fs.writeFileSync(stage, '{"ok":true,"text":');
      else {
        const tmp = stage + '.tmp-example';
        fs.writeFileSync(tmp, JSON.stringify(response), { flush: true });
        if (kind !== '尚未改名的完整临时文件') fs.renameSync(tmp, stage);
        if (kind === '暂存带标记') fs.writeFileSync(dest + '.committed', '');
        if (kind === '已有正式回包') fs.renameSync(stage, dest);
      }
    }, { keepRequest: true });
    const request = path.join(f.requests, name);
    const dest = path.join(f.responses, name);
    assert.ok(fs.existsSync(request));
    let publication;
    const staged = dest + '.ready';
    if (kind === 'runner 抢先改名' || kind === '发布暂存失败') {
      const link = fs.linkSync;
      const rename = fs.renameSync;
      t.mock.method(fs, 'linkSync', (from, to) => {
        if (from === staged && to === dest) {
          if (kind === '发布暂存失败') throw syntheticIO();
          rename(from, to);
          // runner 恰好先消耗暂存名。worker 自己的改名得到 ENOENT。
          // 现在改用排他硬链接，源路径被抢先清理时同样返回 ENOENT。
        }
        return link(from, to);
      });
    }
    const persist = f.queue.persistCardWriterResume.bind(f.queue);
    t.mock.method(f.queue, 'persistCardWriterResume', (job, records) => {
      publication = fs.existsSync(dest);
      if (kind === '保存检查点失败') throw syntheticIO();
      return persist(job, records);
    });
    const writer = f.writer({ sleep: async () => assert.fail('预算检查不轮询') });
    let entered = 0;
    let result;
    const worker = f.worker({
      async maintainMemoryCards() {
        entered += 1;
        const input = kind === '写手输入已变' ? [{ role: 'user', content: '变化后的材料' }] : messages;
        result = f.content(await writer(input));
        return { status: 'no-work' };
      },
      writeMemoryContextSnapshot: () => ({ status: 'written' }),
    });
    await worker.tick();
    assert.equal(entered, Number(admitted), `request=${fs.existsSync(request)} staged=${fs.existsSync(dest + '.ready')} published=${fs.existsSync(dest)}`);
    if (matched) {
      assert.equal(result, body);
      assert.equal(publication, kind !== '发布暂存失败');
      assert.equal(read(f.at(f.queue.pendingDir)).progress.stage, 'snapshot');
      await worker.tick();
      assert.equal(read(f.at(f.queue.doneDir)).result.snapshot.status, 'written');
      assert.equal(fs.existsSync(staged), ['发布暂存失败', '保存检查点失败'].includes(kind));
      assert.equal(fs.existsSync(dest), kind === '保存检查点失败');
      assert.equal(fs.existsSync(dest + '.committed'), false);
    } else {
      const failed = read(f.at(f.queue.failedDir));
      assert.equal(failed.attempts, 6);
      assert.match(failed.error, /attempt budget exhausted \(5\)/);
      assert.equal(fs.existsSync(dest), false);
      assert.equal(fs.existsSync(f.at(f.queue.pendingDir)), false);
    }
    assert.equal(fs.existsSync(request), ['发布暂存失败', '保存检查点失败'].includes(kind));
    assert.equal(f.logs.filter(line => line.includes(' 投递 kind=')).length, 1);
  });
}

test('第五次领取强杀时回包已落盘，第六次领取结算并继续快照', async t => {
  const f = fixture(t);
  const name = await interruptAtFifthClaim(f, f.reply);
  const writer = f.writer({ sleep: async () => assert.fail('已落盘结果无需轮询') });
  let entered = 0;
  const worker = f.worker({
    async maintainMemoryCards() {
      entered += 1;
      assert.equal(f.content(await writer(messages)), body);
      return { status: 'no-work' };
    },
    writeMemoryContextSnapshot: () => ({ status: 'written' }),
  });
  await worker.tick();
  assert.equal(entered, 1);
  assert.equal(read(f.at(f.queue.pendingDir)).progress.stage, 'snapshot');
  assert.equal(fs.existsSync(path.join(f.responses, name)), false);
  await worker.tick();
  const done = read(f.at(f.queue.doneDir));
  assert.equal(done.result.snapshot.status, 'written');
  assert.ok(done.result.organized.rolloverJob.jobId);
  assert.equal(f.logs.filter(line => line.includes(' 投递 kind=')).length, 1);
});

test('已落盘的明确失败回包在第六次领取按写手链结算', async t => {
  const f = fixture(t);
  const name = await interruptAtFifthClaim(f, id => f.reply(id, { ok: false, error: '离线写手拒绝' }));
  const first = f.writer({ sleep: async () => assert.fail('失败回包也无需轮询') });
  let fallback = 0;
  const writer = chainCardWriters([first, async () => { fallback += 1; return body; }], f.log);
  const worker = f.worker({
    async maintainMemoryCards() {
      assert.equal(await writer(messages), body);
      return { status: 'no-work' };
    },
    writeMemoryContextSnapshot: () => ({ status: 'written' }),
  });
  await worker.tick();
  assert.equal(fallback, 1);
  assert.ok(f.logs.some(line => line.includes('第 1 个写手没写成，换下一个')));
  assert.ok(f.logs.every(line => !line.includes('离线写手拒绝')));
  assert.equal(fs.existsSync(path.join(f.responses, name)), false);
  await worker.tick();
  assert.equal(read(f.at(f.queue.doneDir)).result.snapshot.status, 'written');
  assert.equal(f.logs.filter(line => line.includes(' 投递 kind=')).length, 1);
});

for (const kind of ['缺回包', '坏 JSON', '回包缺正文', '回包编号不符', '材料变了']) {
  test(`${kind}，仍按领取预算终止且不再投递`, async t => {
    const f = fixture(t);
    const name = await interruptAtFifthClaim(f, kind === '缺回包' ? null : id => {
      if (kind === '坏 JSON') fs.writeFileSync(path.join(f.responses, id), '{');
      else if (kind === '回包缺正文') f.reply(id, { ok: true });
      else if (kind === '回包编号不符') f.reply(id, { id: 'b'.repeat(32), ok: true, text: body });
      else f.reply(id);
    });
    let entered = 0;
    let fallback = 0;
    let modelCalls = 0;
    let replyChecks = 0;
    const lstat = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (file, ...args) => {
      if (file === path.join(f.responses, name)) replyChecks += 1;
      return lstat(file, ...args);
    });
    const first = f.writer({ sleep: async () => assert.fail('预算检查不轮询') });
    const second = f.writer({ station: '备用离线写手', sleep: async () => { fallback += 1; } });
    const writer = chainCardWriters([first, second], f.log);
    const worker = f.worker({
      async maintainMemoryCards() {
        entered += 1;
        const input = [{ role: 'user', content: '变更后的离线来源' }];
        // 生产卡片维护也可把写手报错变成普通业务结果。
        await writer(input).catch(() => {});
        try { await runMemoryModelIO(() => { modelCalls += 1; }); } catch (_) {}
        return { status: 'no-work' };
      },
    });
    await worker.tick();
    if (kind !== '材料变了') assert.equal(entered, 0);
    assert.equal(fallback, 0);
    assert.equal(modelCalls, 0);
    assert.ok(replyChecks <= 1, '领取预算用尽后禁止轮询原回包');
    const failed = read(f.at(f.queue.failedDir));
    assert.equal(failed.attempts, 6);
    assert.match(failed.error, /attempt budget exhausted \(5\)/);
    assert.equal(f.queue.enqueue({ type: 'card-maintenance', idempotencyKey: f.key }).duplicate, true);
    assert.equal(f.logs.filter(line => line.includes(' 投递 kind=')).length, 1);
    assert.equal(fs.existsSync(path.join(f.responses, name)), kind !== '缺回包');
    assert.equal(fs.existsSync(f.at(f.queue.pendingDir)), false);
  });
}

async function stopWithRequest(t, f, { failSync = false, claimed = false } = {}) {
  if (failSync) {
    const open = fs.openSync;
    const sync = fs.fsyncSync;
    const directoryFds = new Set();
    let injected = false;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      const fd = open(file, ...args);
      if (file === f.requests) directoryFds.add(fd);
      else directoryFds.delete(fd);
      return fd;
    });
    t.mock.method(fs, 'fsyncSync', fd => {
      if (!injected && directoryFds.has(fd) && names(f.requests).length) {
        injected = true;
        throw syntheticIO();
      }
      return sync(fd);
    });
  }
  const waiting = Promise.withResolvers();
  const writer = f.writer({ sleep: async () => {
    waiting.resolve();
    await new Promise(() => {});
  } });
  const worker = f.worker({ maintainMemoryCards: () => writer(messages) });
  void worker.tick().catch(waiting.reject);
  await waiting.promise;
  const name = f.peek();
  if (claimed) assert.equal(read(path.join(f.requests, name)).id, name.slice(0, -5));
  assert.equal(await worker.close(), true);
  assert.equal(fs.existsSync(path.join(f.requests, name)), true, '停机续接先保全请求');
  const pending = read(f.at(f.queue.pendingDir));
  assert.equal(Object.values(pending.cardWriterResume)[0].state.id, name.slice(0, -5));
  if (failSync) assert.ok(f.logs.some(line => line.includes('已公布、目录同步失败：EIO')));
  return name;
}

for (const claimed of [false, true]) {
  test(`目录同步失败后停机续接到期，runner ${claimed ? '已领取可写晚回包' : '未领取只取新请求'}`, async t => {
    const f = fixture(t);
    const name = await stopWithRequest(t, f, { failSync: true, claimed });
    let fallback = 0;
    const writer = chainCardWriters([f.writer(), async () => { fallback += 1; return body; }], f.log);
    const worker = f.worker({
      async maintainMemoryCards() {
        assert.equal(await writer(messages), body);
        return { status: 'no-work' };
      },
      writeMemoryContextSnapshot: () => ({ status: 'written' }),
    });
    await worker.tick();
    await worker.tick();
    assert.equal(fallback, 1);
    assert.equal(read(f.at(f.queue.doneDir)).result.snapshot.status, 'written');
    assert.equal(fs.existsSync(path.join(f.requests, name)), false, '正式旧请求仍会抢占下一次领取');
    if (claimed) {
      f.reply(name);
      assert.ok(fs.existsSync(path.join(f.responses, name)));
    }
    const next = f.writer({ sleep: async () => {
      const [selected] = names(f.requests).sort((a, b) =>
        fs.statSync(path.join(f.requests, a)).mtimeMs - fs.statSync(path.join(f.requests, b)).mtimeMs);
      assert.notEqual(selected, name);
      f.take(selected);
      f.reply(selected);
    } });
    assert.equal(f.content(await next(messages)), body);
    if (claimed) assert.ok(fs.existsSync(path.join(f.responses, name)));
  });
}

const compatDir = process.env.ROLLBACK_COMPAT_DIR;
for (const { stage, legacy } of [
  { stage: 'snapshot', legacy: false },
  { stage: 'cards', legacy: false },
  { stage: 'cards', legacy: true },
]) {
  test(`候选 → 旧版记忆任务进程 → 候选，跳过旧${legacy ? '格式' : '步骤'}票据 (${stage})`, {
    skip: !compatDir && '可选兼容测试：将 ROLLBACK_COMPAT_DIR 指向保留旧票据格式的上一版完整源码根目录',
  }, async t => {
    const f = fixture(t);
    const name = await stopWithRequest(t, f);
    const compat = file => require(path.join(compatDir, file));
    const { createMemoryWorker: createCompat } = compat('apps/workers/agent-memory-worker.js');
    const { MemoryWorkerQueue: CompatQueue } = compat('memory/worker/memory-worker-queue.js');
    const { processMemoryStage: compatStage } = compat('memory/worker/memory-worker-stages.js');
    const status = stage === 'snapshot' ? 'no-work' : 'generated';
    const previous = f.worker({ maintainMemoryCards: () => ({ status }) },
      createCompat, new CompatQueue({ directory: f.queue.directory }), compatStage);
    await previous.tick();
    await previous.close();
    const pendingFile = f.at(f.queue.pendingDir);
    const pending = read(pendingFile);
    assert.equal(pending.progress.stage, stage);
    assert.equal(pending.progress.cardSteps, 1);
    const [record] = Object.values(pending.cardWriterResume);
    assert.equal(record.state.id, name.slice(0, -5));
    if (legacy) {
      delete record.position;
      atomicWrite(pendingFile, pending);
    }
    const lstat = fs.lstatSync;
    let reads = 0;
    t.mock.method(fs, 'lstatSync', (file, ...args) => {
      if (file === path.join(f.responses, name)) reads += 1;
      return lstat(file, ...args);
    });
    const candidate = f.worker({
      maintainMemoryCards: () => ({ status: 'no-work' }),
      writeMemoryContextSnapshot: () => ({ status: 'written' }),
    });
    await candidate.tick();
    if (stage === 'cards') await candidate.tick();
    assert.equal(read(f.at(f.queue.doneDir)).result.snapshot.status, 'written');
    assert.equal(reads, 0);
    assert.equal(fs.existsSync(path.join(f.requests, name)), false);
    if (!legacy) assert.match(f.logs.join('\n'), new RegExp(`作废.*${stage}`));
  });
}

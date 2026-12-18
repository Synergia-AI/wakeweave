// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { createSolCardCall } = require('../../../../providers/helpers/sol-card-client.js');
const { withCardWriterResume } = require('../../../../core/transport/card-writer-resume.js');
const { MemoryWorkerQueue } = require('../../../../memory/worker/memory-worker-queue.js');
const { createMemoryWorker } = require('../../../../apps/workers/agent-memory-worker.js');
const { chainCardWriters } = require('../../../../memory/cards/period/memory-card-writers.js');
const { recoverRelayTemporaries } = require('../../../../providers/helpers/relay-request-files.js');

function setup(t, { claim = true } = {}) {
  const root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'relay-request-'));
  t.after(() => root.remove());
  const queue = new MemoryWorkerQueue({ directory: path.join(root.path, 'queue') });
  const enqueued = queue.enqueue({ type: 'cards' });
  const job = claim ? queue.claimNext() : enqueued;
  const baseDir = path.join(root.path, 'relay');
  const requests = path.join(baseDir, 'requests');
  fs.mkdirSync(requests, { recursive: true });
  fs.mkdirSync(path.join(baseDir, 'responses'));
  const owner = createHash('sha256').update(queue.directory).digest('hex').slice(0, 32);
  const writer = createSolCardCall({ baseDir, log() {} });
  const args = [{ role: 'user', content: '合成材料' }];
  const call = persist => {
    const records = {};
    return withCardWriterResume(records, () => persist(job, records), () => writer(args), {
      relayOwner: owner, registerRelayDirectory: directory => queue.registerCardWriterRelay(directory),
    });
  };
  return { queue, job, baseDir, requests, owner, writer, args, call };
}

test('队列出票前 ENOSPC 清理本次尚未公布的材料', async t => {
  const { queue, job, requests, call } = setup(t);
  const prior = fs.readFileSync(job._file);
  const original = fs.writeFileSync;
  const full = Object.assign(new Error('合成盘满'), { code: 'ENOSPC' });
  t.mock.method(fs, 'writeFileSync', (file, ...rest) => {
    if (typeof file === 'string' && file.startsWith(`${job._file}.tmp-`)) throw full;
    return original(file, ...rest);
  });
  await assert.rejects(call(queue.persistCardWriterResume.bind(queue)), { code: 'ENOSPC' });
  assert.deepEqual(fs.readdirSync(requests), []);
  assert.deepEqual(fs.readFileSync(job._file), prior);
});

test('提交状态不明时按租约对账，只清自己的孤立临时票据', async t => {
  const { queue, job, baseDir, requests, owner, call, writer, args } = setup(t);
  await assert.rejects(call((...items) => {
    queue.persistCardWriterResume(...items);
    throw Object.assign(new Error('合成提交结果不明'), { code: 'EIO' });
  }), { code: 'EIO' });
  const [referenced] = fs.readdirSync(requests);
  const original = fs.readFileSync(path.join(requests, referenced));
  const { id } = JSON.parse(original);
  const [ticket] = Object.values(JSON.parse(fs.readFileSync(job._file, 'utf8')).cardWriterResume);
  assert.equal(ticket.state.id, id);
  assert.equal(referenced, `card-writer-${owner}-${id}.json.tmp`);
  assert.equal(fs.statSync(path.join(requests, referenced)).mode & 0o777, 0o600);
  const orphan = `card-writer-${owner}-${'a'.repeat(32)}.json.tmp`;
  const foreign = `card-writer-${'b'.repeat(32)}-${'c'.repeat(32)}.json.tmp`;
  const legacy = `${'d'.repeat(32)}.json.tmp`;
  for (const name of [orphan, foreign, legacy]) fs.writeFileSync(path.join(requests, name), '合成');
  const reopened = new MemoryWorkerQueue({ directory: queue.directory });
  assert.equal(reopened.recoverAllRunning(), 1);
  const relayDirs = reopened.registeredCardWriterRelays();
  assert.deepEqual(relayDirs, [baseDir]);
  recoverRelayTemporaries({ relayDirs, leaseDirs: [reopened.pendingDir, reopened.runningDir], relayOwner: owner });
  assert.deepEqual(fs.readdirSync(requests).sort(), [referenced, foreign, legacy].sort());
  const resumed = reopened.claimNext();
  assert.equal(resumed.jobId, job.jobId);
  const formal = path.join(requests, `${id}.json`);
  const rename = fs.renameSync;
  let published;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to === formal) published = fs.readFileSync(to);
  });
  fs.writeFileSync(path.join(baseDir, 'responses', `${id}.json`), JSON.stringify({ ok: true, text: '合成回执' }));
  const reply = await withCardWriterResume(resumed.cardWriterResume, () => {}, () => writer(args));
  assert.equal(reply.choices[0].message.content, '合成回执');
  assert.deepEqual(published, original);
  assert.equal(fs.existsSync(formal), false);
});

test('正式名已被 runner 领取后目录同步报错，仍等待同号回包', async t => {
  // 回包在第一次轮询合成，实际磁盘负载不决定它是否已超过等待期限。
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { queue, baseDir, requests } = setup(t);
  queue.recoverAllRunning();
  const published = [];
  const logs = [];
  const originalOpen = fs.openSync;
  const originalFsync = fs.fsyncSync;
  const directories = new Set();
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = originalOpen(file, ...args);
    directories.delete(fd);
    if (file === requests) directories.add(fd);
    return fd;
  });
  t.mock.method(fs, 'fsyncSync', fd => {
    if (directories.has(fd) && !published.length) {
      const name = fs.readdirSync(requests).find(entry => /^[a-f0-9]{32}\.json$/.test(entry));
      if (name) {
        published.push(name);
        fs.renameSync(path.join(requests, name), path.join(baseDir, name));
        throw Object.assign(new Error('合成目录同步错误'), { code: 'EIO', retryAt: 1 });
      }
    }
    return originalFsync(fd);
  });
  let sleeps = 0;
  const writer = createSolCardCall({ baseDir, log: line => logs.push(line), timeoutMs: 100,
    async sleep() {
      sleeps++;
      const [name] = published;
      assert.ok(name, 'runner 应已领取正式请求');
      const lease = fs.readdirSync(queue.runningDir).find(entry => entry.endsWith('.json'));
      const [record] = Object.values(JSON.parse(fs.readFileSync(path.join(queue.runningDir, lease))).cardWriterResume);
      assert.equal(record.state.id + '.json', name);
      assert.equal(Object.hasOwn(record.state, 'publicationUncertain'), false);
      fs.writeFileSync(path.join(baseDir, 'responses', name), JSON.stringify({ ok: true, text: '原编号回包' }));
    },
  });
  const worker = createMemoryWorker({ queue, log: line => logs.push(line), engine: {
    async processMemoryWorkerJob() {
      const response = await writer([{ role: 'user', content: '合成材料' }]);
      return { text: response.choices[0].message.content };
    },
  } });
  await worker.tick();
  assert.equal(fs.readdirSync(queue.doneDir).length, 1, logs.join('\n'));
  await worker.tick();
  assert.equal(sleeps, 1);
  assert.deepEqual(fs.readdirSync(requests), []);
  assert.match(logs.join('\n'), /已公布、目录同步失败.*EIO.*可能重复/);
});

test('已隔离的坏原件保留，继续检查其余租约并报告归属不明的临时件', t => {
  const { queue, job, baseDir, requests, owner } = setup(t);
  queue.registerCardWriterRelay(baseDir);
  const unmapped = 'a'.repeat(32);
  const referenced = 'b'.repeat(32);
  const temporary = id => path.join(requests, `card-writer-${owner}-${id}.json.tmp`);
  for (const id of [unmapped, referenced]) fs.writeFileSync(temporary(id), `合成 ${id}`);
  queue.persistCardWriterResume(job, {
    ticket: { state: { relayDir: baseDir, id: referenced, relayOwner: owner } },
  });
  const { jobId } = queue.enqueue({ type: 'cards', idempotencyKey: '损坏票据' });
  fs.writeFileSync(path.join(queue.pendingDir, `${jobId}.json`), '{');
  assert.equal(queue.claimNext(), null);
  const corrupt = path.join(queue.failedDir, `${jobId}.json`);
  assert.equal(fs.readFileSync(corrupt, 'utf8'), '{');
  const logs = [];
  recoverRelayTemporaries({ relayDirs: queue.registeredCardWriterRelays(),
    leaseDirs: [queue.pendingDir, queue.runningDir, queue.failedDir], failedDir: queue.failedDir,
    relayOwner: owner, log: line => logs.push(line) });
  assert.equal(fs.readFileSync(corrupt, 'utf8'), '{');
  for (const id of [unmapped, referenced]) assert.equal(fs.readFileSync(temporary(id), 'utf8'), `合成 ${id}`);
  assert.ok(logs.some(line => line.includes(jobId) && line.includes('隔离')));
  assert.ok(logs.some(line => line.includes(unmapped) && line.includes('人工核对')));
  assert.ok(!logs.some(line => line.includes(referenced) && line.includes('人工核对')));
});

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createMemoryWorker } = require('../../../../apps/workers/agent-memory-worker.js');
const { MemoryWorkerQueue } = require('../../../../memory/worker/memory-worker-queue.js');
const { requestFoldCandidate } = require('../../../../providers/helpers/fold-request.js');
const { runCardWriter } = require('../../../../core/transport/card-writer-resume.js');
const { runMemoryModelIO } = require('../../../../core/transport/memory-model-stop.js');

for (const phase of ['headers', 'body']) {
  test(`记忆 worker 在模型 ${phase} 等待中归还原检查点与次数`, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-stop-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const queue = new MemoryWorkerQueue({ directory });
    queue.enqueue({ type: 'card-maintenance', idempotencyKey: 'fixture' });
    const previous = queue.claimNext();
    queue.retry(previous, Object.assign(new Error('前次真实失败'), { code: 'EIO', retryAt: 1 }));
    const { promise: entered, resolve: enter } = Promise.withResolvers();
    let aborted = false;
    let afterModel = false;
    let engineClosed = false;
    t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
      const hold = () => new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          aborted = true;
          reject(signal.reason);
        }, { once: true });
        enter();
      });
      return phase === 'headers' ? hold() : { ok: true, status: 200, text: hold };
    });
    const logs = [];
    const engine = {
      async processMemoryWorkerJob(_job, { checkpoint }) {
        checkpoint({ stage: 'cards', cardSteps: 2 });
        try {
          return await requestFoldCandidate({
            provider: { url: 'https://worker.example.invalid', apiKey: 'fixture' },
            model: 'fixture', messages: [], requestTimeoutMs: 60_000,
          });
        } finally {
          afterModel = true;
        }
      },
      close() { engineClosed = true; },
    };
    const worker = createMemoryWorker({ queue, engine, log: line => logs.push(line) });
    void worker.tick();
    await entered;
    assert.equal(await worker.close(), true);
    assert.equal(engineClosed, true);
    assert.equal(aborted, true);
    assert.equal(afterModel, false);
    assert.deepEqual(fs.readdirSync(queue.runningDir), []);
    assert.deepEqual(fs.readdirSync(queue.failedDir), []);
    const next = new MemoryWorkerQueue({ directory }).claimNext();
    assert.equal(next.jobId, previous.jobId);
    assert.equal(next.attempts, 2);
    assert.deepEqual(next.progress, { stage: 'cards', cardSteps: 2 });
    assert.equal(next.lastError, 'EIO');
    assert.equal(next.lastErrorCode, 'EIO');
    assert.match(logs.at(-1), /归还 job=.*检查点 cards/);
  });
}

for (const kind of ['returned', 'threw']) {
  test(`跨卡片检查点停机后，只恢复当前步的同输入票据（上一步 ${kind}）`, async t => {
    const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'writer-checkpoint-'));
    t.after(() => temp.remove());
    const queue = new MemoryWorkerQueue({ directory: temp.path });
    const { jobId } = queue.enqueue({ type: 'card-maintenance', idempotencyKey: kind });
    const entered = Promise.withResolvers();
    const input = ['fixture', '两步相同的材料'];
    const worker = createMemoryWorker({ queue, log() {}, engine: {
      async processMemoryWorkerJob(_job, { checkpoint }) {
        checkpoint({ stage: 'cards', cardSteps: 1 });
        try {
          await runCardWriter(input, () => {
            if (kind === 'threw') throw new Error('旧步骤失败');
            return '旧步骤正文';
          });
        } catch (error) { assert.equal(error.message, '旧步骤失败'); }
        checkpoint({ stage: 'cards', cardSteps: 2 });
        return runCardWriter(input, ticket => {
          ticket.save({ id: 'current-ticket' }, true);
          entered.resolve();
          return runMemoryModelIO(() => new Promise(() => {}));
        });
      },
    } });
    void worker.tick();
    await entered.promise;
    const read = directory => JSON.parse(fs.readFileSync(path.join(directory, jobId + '.json'), 'utf8'));
    const durable = Object.values(read(queue.runningDir).cardWriterResume);
    assert.equal(await worker.close(), true);
    const pending = read(queue.pendingDir);
    let invoked = 0;
    const restarted = createMemoryWorker({ queue: new MemoryWorkerQueue({ directory: temp.path }), log() {}, engine: {
      async processMemoryWorkerJob(job) {
        assert.equal(job.progress.cardSteps, 2);
        return runCardWriter(input, ticket => {
          invoked++;
          assert.deepEqual(ticket.state, { id: 'current-ticket' });
          return '当前步骤正文';
        });
      },
    } });
    await restarted.tick();
    assert.equal(invoked, 1, '重启后旧步骤的正文或错误不能替代当前调用');
    assert.equal(read(queue.doneDir).result, '当前步骤正文');
    assert.deepEqual(durable, [{ state: { id: 'current-ticket' }, position: 'cards:2' }]);
    assert.deepEqual(Object.values(pending.cardWriterResume), durable);
  });
}

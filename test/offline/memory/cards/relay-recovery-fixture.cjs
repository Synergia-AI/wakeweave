// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const messages = [{ role: 'user', content: '离线补写材料' }];
const body = '第五次领取的离线回包';
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function fixture(tree, root) {
  const load = file => require(path.join(tree, file));
  const { createMemoryWorker } = load('apps/workers/agent-memory-worker.js');
  const { MemoryWorkerQueue, atomicWrite } = load('memory/worker/memory-worker-queue.js');
  const { processMemoryStage } = load('memory/worker/memory-worker-stages.js');
  const { createSolCardCall } = load('providers/helpers/sol-card-client.js');
  const queue = new MemoryWorkerQueue({ directory: path.join(root, 'queue'), log() {} });
  const relay = path.join(root, 'relay');
  const requests = path.join(relay, 'requests');
  const responses = path.join(relay, 'responses');
  const logs = path.join(root, 'log');
  const business = path.join(root, 'cards');
  const log = line => fs.appendFileSync(logs, line + '\n');
  const writer = (options = {}) => createSolCardCall({
    baseDir: relay, log, timeoutMs: 100, pollMs: 5,
    sleep: async () => assert.fail('本地结算进入轮询'),
    ...options,
  });
  const worker = (boundary = () => {}, afterReply) => createMemoryWorker({
    queue, log, engine: {
      processMemoryWorkerJob: (job, controls) => processMemoryStage({ job, ...controls, backend: {
        async maintainMemoryCards() {
          const result = await writer()(messages);
          boundary('before-card');
          if (afterReply) await afterReply();
          fs.appendFileSync(business, result.choices[0].message.content + '\n');
          return { status: 'no-work' };
        },
        writeMemoryContextSnapshot: () => ({ status: 'written' }),
      } }),
    },
  });
  return { load, queue, atomicWrite, worker, writer, requests, responses, logs, business };
}

async function seed(f, kind = 'staged') {
  fs.mkdirSync(f.requests, { recursive: true });
  fs.mkdirSync(f.responses, { recursive: true });
  const idempotencyKey = '离线第六次领取';
  const { jobId } = f.queue.enqueue({ type: 'card-maintenance', idempotencyKey });
  const at = dir => path.join(dir, jobId + '.json');
  f.atomicWrite(at(f.queue.pendingDir), { ...read(at(f.queue.pendingDir)), attempts: 4 });
  const job = f.queue.claimNext();
  const { withCardWriterResume } = f.load('core/transport/card-writer-resume.js');
  const records = {};
  let name;
  const writer = f.writer({ sleep: async () => {
    [name] = fs.readdirSync(f.requests).filter(file => file.endsWith('.json'));
    throw Object.assign(new Error('第五次领取中止'), { code: 'EIO' });
  } });
  await assert.rejects(withCardWriterResume(records, () => f.queue.persistCardWriterResume(job, records),
    () => writer(messages)), { code: 'EIO' });
  const id = name.slice(0, -5);
  const request = path.join(f.requests, name);
  const formal = path.join(f.responses, name);
  const staged = formal + '.ready';
  fs.writeFileSync(request, JSON.stringify({ id, prompt: '离线补写材料', effort: 'high' }));
  const reply = JSON.stringify({ id, ok: true, text: body });
  fs.writeFileSync(kind === 'formal' ? formal : staged, reply, { flush: true });
  assert.equal(f.queue.recoverAllRunning(), 1);
  return { at, id, idempotencyKey, request, formal, staged, reply };
}

async function crashAt(tree, root, boundary, formal) {
  const f = fixture(tree, root);
  const kill = at => { if (at === boundary) process.kill(process.pid, 'SIGKILL'); };
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    rename(from, to);
    if (from === formal + '.ready' && to === formal) kill('published');
  };
  const link = fs.linkSync;
  fs.linkSync = (from, to) => {
    link(from, to);
    if (from === formal + '.ready' && to === formal) kill('published');
  };
  const claim = f.queue.claimNext.bind(f.queue);
  f.queue.claimNext = (...args) => {
    const job = claim(...args);
    if (job) kill('claimed');
    return job;
  };
  const persist = f.queue.persistCardWriterResume?.bind(f.queue);
  f.queue.persistCardWriterResume = (...args) => {
    kill('before-save');
    persist(...args);
    kill('saved');
  };
  const checkpoint = f.queue.checkpoint.bind(f.queue);
  f.queue.checkpoint = (...args) => {
    checkpoint(...args);
    kill('committed');
  };
  await f.worker(kill).tick();
}

if (require.main === module) {
  crashAt(...process.argv.slice(2)).catch(error => { console.error(error); process.exitCode = 1; });
}
module.exports = { fixture, seed, read, body };

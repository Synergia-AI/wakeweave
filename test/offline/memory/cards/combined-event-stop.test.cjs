// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createMemoryWorker } = require('../../../../apps/workers/agent-memory-worker.js');
const { createBridgeMemoryCards } = require('../../../../apps/engine/composition/bridge-memory-composition.js');
const { MemoryWorkerQueue } = require('../../../../memory/worker/memory-worker-queue.js');
const { processMemoryStage } = require('../../../../memory/worker/memory-worker-stages.js');
const { dayPeriod } = require('../../../../core/history/memory-time.js');
const { requestFoldCandidate } = require('../../../../providers/helpers/fold-request.js');

const now = () => Date.parse('2026-12-02T08:00:00.000Z');
const at = '2026-12-01T04:00:00.000Z';

function open(root, setting) {
  const manager = createBridgeMemoryCards({
    memoryCardDir: path.join(root, 'cards'), historyFile: path.join(root, 'history.json'),
    memoryIntimacyPolicy: 'lossless', characterRoster: '', ...setting,
  }, {
    history: { getData: () => ({ rounds: [], summaryHistory: [{ id: 'fixture-fold', at,
      text: '合成素材', sourceRange: { startAt: at, endAt: at } }] }) },
    log() {}, traceLog() {},
    fold: messages => requestFoldCandidate({ provider: { url: 'https://fold.example.invalid', apiKey: 'fixture' },
      model: 'fixture', messages, requestTimeoutMs: 60_000 }),
  });
  manager.now = now;
  manager.eventCards.now = now;
  const queue = new MemoryWorkerQueue({ directory: path.join(root, 'queue') });
  const worker = createMemoryWorker({ queue, log() {}, engine: {
    processMemoryWorkerJob: (job, controls) => processMemoryStage({ job, ...controls,
      backend: { maintainMemoryCards: options => manager.maintainOne(options) } }),
  } });
  return { manager, queue, worker };
}

for (const setting of [{ memoryEventsInSeparateWorker: false }, {}]) {
  test(`合并模式（${Object.keys(setting).length ? '关闭独立进程' : '省略开关'}）两次停机后仍可写完同一事件`, async t => {
    const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'combined-event-stop-'));
    t.after(() => temp.remove());
    const first = open(temp.path, setting);
    const source = first.manager.sources()[0];
    const { dayKey, id } = source;
    first.manager.store.appendCard({ cardType: 'day', period: dayPeriod(dayKey, first.manager.memoryPolicy.time),
      sourceIds: [id], policy: 'lossless', content: '现有日卡' });
    first.manager.eventCards.appendPlan(dayKey, 'fixture', [{ title: '合成事件',
      sourceIds: [id], startAt: at, endAt: at }]);
    const { jobId } = first.queue.enqueue({ type: 'card-maintenance', idempotencyKey: 'combined' });
    let entered;
    let hung = true;
    let aborted = 0;
    const body = '**摘要**\n' + '实验者整理一份合成档案。'.repeat(35) + '\n<!-- event-intimate: false -->';
    t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
      if (!hung) return new Response(JSON.stringify({ choices: [{ message: { content: body }, finish_reason: 'stop' }] }));
      entered.resolve();
      return new Promise((_, reject) => signal.addEventListener('abort', () => {
        aborted++;
        reject(signal.reason);
      }, { once: true }));
    });
    let attempts = 0;
    const snapshots = [];
    for (const f of [first, open(temp.path, setting)]) {
      entered = Promise.withResolvers();
      const tick = f.worker.tick();
      await Promise.race([entered.promise, tick]);
      assert.equal(await f.worker.close(), true);
      const envelope = JSON.parse(fs.readFileSync(path.join(f.queue.pendingDir, jobId + '.json'), 'utf8'));
      assert.equal(envelope.attempts, 0);
      assert.deepEqual(fs.readdirSync(f.queue.runningDir), []);
      attempts++;
      snapshots.push(f.manager.eventCards.revisions().filter(row => row.type === 'event-attempt-cancelled').length);
    }
    hung = false;
    const resumed = open(temp.path, setting);
    await resumed.worker.tick();
    const store = resumed.manager.eventCards;
    assert.equal(store.effectiveEvents().length, 1, '两次停机以后仍有事件额度');
    assert.equal(store.revisions().at(-1).number, 1);
    assert.equal(store.revisions().at(-1).completed, true);
    assert.deepEqual(snapshots, [1, 2]);
    assert.equal(aborted, attempts);
    assert.deepEqual(store.pendingEventIssues(), []);
  });
}

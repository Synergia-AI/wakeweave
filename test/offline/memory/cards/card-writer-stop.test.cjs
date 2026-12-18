// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { body, progress } = require('./card-writer-stop-fixture.cjs');
const { MemoryWorkerQueue } = require('../../../../memory/worker/memory-worker-queue.js');
const { WORKER_STOP_LIMIT_MS } = require('../../../../core/transport/worker-stop.js');

function setup(t) {
  const directory = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'card-writer-stop-'));
  t.after(() => directory.remove());
  const root = directory.path;
  for (const kind of ['sol', 'opus']) {
    for (const dir of ['requests', 'responses']) fs.mkdirSync(path.join(root, kind, dir), { recursive: true });
    fs.writeFileSync(path.join(root, kind, 'heartbeat'), String(Date.now()));
  }
  const queue = new MemoryWorkerQueue({ directory: path.join(root, 'queue') });
  const { jobId } = queue.enqueue({ type: 'card-maintenance', idempotencyKey: '离线停机' });
  const job = queue.claimNext();
  queue.checkpoint(job, progress);
  queue.retry(job, Object.assign(new Error('前次真实失败'), { retryAt: 1, code: 'FIXTURE_FAILURE' }));
  const pending = path.join(queue.pendingDir, jobId + '.json');
  const read = () => JSON.parse(fs.readFileSync(pending, 'utf8'));
  const original = read();
  function assertNoRunningJobs() {
    const files = fs.readdirSync(queue.runningDir);
    assert.deepEqual(files.filter(name => !/^\.card-writer-relay-[a-f0-9]{32}\.registry$/.test(name)), []);
  }
  function assertPaused() {
    assert.deepEqual(fs.readdirSync(queue.pendingDir), [jobId + '.json']);
    assertNoRunningJobs();
    for (const dir of [queue.doneDir, queue.failedDir]) assert.deepEqual(fs.readdirSync(dir), []);
    const { cardWriterResume, ...rest } = read();
    assert.deepEqual(rest, original);
    return cardWriterResume;
  }
  function assertAdvanced(status) {
    const next = read();
    assert.equal(next.attempts, 0);
    assert.equal(next.progress.cardSteps, progress.cardSteps + 1);
    assert.equal(next.progress.cardResults.at(-1).status, status);
    assert.equal(Object.hasOwn(next, 'cardWriterResume'), false);
    assert.equal(next.lastError, null);
    assertNoRunningJobs();
  }
  return { root, read, assertPaused, assertAdvanced };
}

function launch(root, kind, phase) {
  return spawnSync(process.execPath, [require.resolve('./card-writer-stop-fixture.cjs'), root, kind, phase],
    { encoding: 'utf8', timeout: WORKER_STOP_LIMIT_MS + 5000 });
}

function run(t, root, kind, phase, recovered = 0) {
  const result = launch(root, kind, phase);
  assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
  const sample = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.equal(sample.stopped, true);
  assert.ok(sample.elapsed < WORKER_STOP_LIMIT_MS, JSON.stringify(sample));
  assert.equal(sample.recovered, recovered);
  t.diagnostic(`${kind} ${phase} 收尾 ${sample.elapsed.toFixed(1)} ms，实际投递 ${sample.published.join(',')}`);
  return sample;
}

test('公布前进程退出，重启只公布同一张临时票据', t => {
  const f = setup(t);
  const interrupted = launch(f.root, 'sol', 'before-publish');
  assert.equal(interrupted.status, 86, interrupted.stderr);
  const requests = path.join(f.root, 'sol', 'requests');
  const [temporary] = fs.readdirSync(requests);
  const owner = createHash('sha256').update(path.join(f.root, 'queue')).digest('hex').slice(0, 32);
  const bytes = fs.readFileSync(path.join(requests, temporary));
  const name = JSON.parse(bytes).id + '.json';
  assert.match(name, /^[a-f0-9]{32}\.json$/);
  assert.equal(temporary, `card-writer-${owner}-${name}.tmp`);
  assert.deepEqual(run(t, f.root, 'sol', 'relay-wait', 1).published, ['sol']);
  assert.deepEqual(fs.readdirSync(requests), [name]);
  assert.deepEqual(fs.readFileSync(path.join(requests, name)), bytes);
});

test('等待 Agent 分配连接时停机，重启只投一次原 HTTP 请求', t => {
  const f = setup(t);
  const stopped = run(t, f.root, 'http', 'before-connect');
  assert.equal(stopped.connects, 1);
  assert.deepEqual(stopped.http, []);
  const resumed = run(t, f.root, 'http', 'success');
  assert.equal(resumed.station, 'miyaip-card-writer');
  assert.equal(resumed.http.length, 1);
  assert.deepEqual(resumed.published, []);
});

test('socket 已分配而尚未连接，停机后晚到 connect 不派出正文', t => {
  const f = setup(t);
  assert.deepEqual(run(t, f.root, 'http', 'before-connected-socket').http, []);
  const resumed = run(t, f.root, 'http', 'success');
  assert.equal(resumed.station, 'miyaip-card-writer');
  assert.equal(resumed.http.length, 1);
});

test('持久化后创建 ClientRequest 前退出，重启仍可发送同一调用', t => {
  const f = setup(t);
  const crashed = launch(f.root, 'http', 'before-client-request');
  assert.equal(crashed.status, 86, crashed.stderr);
  assert.deepEqual(JSON.parse(crashed.stdout), { connects: 0 });
  const resumed = run(t, f.root, 'http', 'success', 1);
  assert.equal(resumed.station, 'miyaip-card-writer');
  assert.equal(resumed.http.length, 1);
  assert.deepEqual(resumed.published, []);
});

test('材料变了也先等原回包，原票据和正文不会套到新材料', t => {
  const f = setup(t);
  assert.deepEqual(run(t, f.root, 'sol', 'relay-wait').published, ['sol']);
  const requests = path.join(f.root, 'sol', 'requests');
  const responses = path.join(f.root, 'sol', 'responses');
  const [name] = fs.readdirSync(requests);
  const id = name.slice(0, -5);
  const reply = JSON.stringify({ id, ok: true, text: '只对应旧来源。' });
  fs.writeFileSync(path.join(responses, name), reply);
  const result = run(t, f.root, 'sol', 'new-material');
  assert.deepEqual(result.published, ['sol']);
  assert.equal(result.text, body);
  assert.deepEqual(fs.readdirSync(requests), []);
  assert.equal(fs.readFileSync(path.join(responses, name), 'utf8'), reply);
  f.assertAdvanced('generated');
});

test('原回包同名目录使写卡结束等待，撤下正式请求并保留回包路径', t => {
  const f = setup(t);
  assert.deepEqual(run(t, f.root, 'sol', 'relay-wait').published, ['sol']);
  f.assertPaused();
  const requests = path.join(f.root, 'sol', 'requests');
  const [name] = fs.readdirSync(requests);
  const response = path.join(f.root, 'sol', 'responses', name);
  fs.mkdirSync(response);
  const failed = run(t, f.root, 'sol', 'complete');
  assert.deepEqual(failed.published, []);
  assert.equal(failed.error, 'EISDIR');
  f.assertAdvanced('failed');
  assert.ok(fs.statSync(response).isDirectory());
  assert.deepEqual(fs.readdirSync(requests), []);
});

for (const kind of ['sol', 'opus']) {
  for (const claimed of [false, true]) {
    test(`${kind} 中继${claimed ? '已' : '未'}领取，两次停机仍只接续原票据`, t => {
      const f = setup(t);
      const requests = path.join(f.root, kind, 'requests');
      const responses = path.join(f.root, kind, 'responses');
      assert.deepEqual(run(t, f.root, kind, 'relay-wait').published, [kind]);
      const [name] = fs.readdirSync(requests);
      const request = path.join(requests, name);
      const bytes = fs.readFileSync(request, 'utf8');
      const { id } = JSON.parse(bytes);
      assert.equal(name, id + '.json');
      assert.equal(bytes, JSON.stringify({ id, prompt: '【本次材料】\n离线写卡材料', effort: 'high' }));
      const saved = f.assertPaused();
      assert.deepEqual(Object.values(saved).map(record => record.state.id), [id]);
      if (claimed && kind === 'opus') {
        // 有的中转领取后移走请求。Sol runner 在发布回执前始终保留请求。
        fs.renameSync(request, path.join(f.root, 'claimed.json'));
      }
      if (claimed) fs.writeFileSync(path.join(responses, name + '.ready'), '');
      // 普通票据续接仍遵守心跳期限，这里用新鲜心跳验证连续停机。
      if (kind === 'opus') fs.writeFileSync(path.join(f.root, kind, 'heartbeat'), String(Date.now()));
      assert.deepEqual(run(t, f.root, kind, 'relay-wait').published, []);
      assert.deepEqual(f.assertPaused(), saved);
      if (claimed && kind === 'opus') {
        assert.deepEqual(fs.readdirSync(requests), []);
        assert.equal(fs.readFileSync(path.join(f.root, 'claimed.json'), 'utf8'), bytes);
      } else {
        assert.deepEqual(fs.readdirSync(requests), [name]);
        assert.equal(fs.readFileSync(request, 'utf8'), bytes);
      }
      fs.writeFileSync(path.join(responses, name), JSON.stringify({ id, ok: true, text: body }));
      const result = run(t, f.root, kind, 'complete');
      assert.deepEqual(result.published, []);
      assert.equal(result.station, kind + '-card-writer');
      assert.equal(result.text, body);
      assert.equal(fs.existsSync(path.join(responses, name)), false);
      f.assertAdvanced('generated');
    });
  }
}

for (const kind of ['http', 'fold']) {
  for (const phase of ['before-send', 'before-headers', 'before-body-end']) {
    test(`${kind} 写手 ${phase} 取消 I/O 并按原检查点重启`, t => {
      const f = setup(t);
      const dispatched = phase === 'before-send' ? 0 : 1;
      const first = run(t, f.root, kind, phase);
      assert.equal(first.aborted, dispatched);
      assert.equal(kind === 'http' ? first.http.length : first.fold, dispatched);
      f.assertPaused();
      const result = run(t, f.root, kind, 'complete');
      assert.deepEqual(result.published, []);
      if (kind === 'http') {
        assert.deepEqual(fs.readdirSync(path.join(f.root, 'opus', 'requests')), []);
        assert.equal(result.http.length, 1 - dispatched);
        if (dispatched) {
          assert.equal(result.error, 'API_CARD_RESUME_UNAVAILABLE');
          f.assertAdvanced('failed');
          return;
        }
      } else {
        assert.equal(result.fold, 1);
      }
      assert.equal(result.text, body);
      f.assertAdvanced('generated');
    });
  }
}

test('HTTP 退避停机后只剩第二次调用，前序 Opus 与 HTTP 调用不再重发', t => {
  const f = setup(t);
  const first = run(t, f.root, 'http', 'retry');
  assert.deepEqual(first.published, ['opus']);
  assert.equal(first.http.length, 1);
  const state = f.assertPaused();
  assert.deepEqual(Object.values(state).filter(record => record.state).map(record =>
    [record.state.phase, record.state.attempt]), [['retry', 2]]);
  const result = run(t, f.root, 'http', 'retry-failure');
  assert.deepEqual(result.published, []);
  assert.deepEqual(result.http, first.http);
  assert.equal(result.error, 'API_CARD_HTTP');
  f.assertAdvanced('failed');
});

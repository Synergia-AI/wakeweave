// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { test } = require('node:test');
const { seed, providerEnv, invocation } = require('./event-worker-stop-fixture.cjs');
const { WORKER_STOP_LIMIT_MS } = require('../../../../core/transport/worker-stop.js');
const { EVENT_ACTIVITY_FILE } = require('../../../../core/durable/background-worker-state.js');
const { acquireInstanceLock } = require('../../../../core/durable/instance-lock.js');
const { EventCardStore } = require('../../../../memory/cards/event/event-card-store.js');

function temp(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'event-stop-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function launch(root, hang, stopAt, signal = 'SIGTERM') {
  const child = spawn(process.execPath, ['--require', require.resolve('./event-worker-stop-fixture.cjs'),
    require.resolve('../../../../apps/workers/agent-event-worker.js')], {
    env: { ...process.env, ...providerEnv(), AGENT_DEPLOY_ROOT: root, INVOCATION_ID: invocation,
      WORKER_STOP_FETCH_FIXTURE: hang || 'none' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const calls = [];
  let logs = '';
  let stoppedAt;
  function inspect(event) {
    if (stoppedAt === undefined && stopAt(event)) {
      stoppedAt = performance.now();
      child.kill(signal);
    }
  }
  child.stdout.setEncoding('utf8').on('data', chunk => {
    logs += chunk;
    inspect({ logs });
  });
  child.stderr.setEncoding('utf8').on('data', chunk => { logs += chunk; });
  child.on('message', message => {
    calls.push(message);
    inspect(message);
  });
  return new Promise((resolve, reject) => {
    const poll = setInterval(() => inspect({ logs }), 10);
    const timeout = setTimeout(() => child.kill('SIGKILL'), WORKER_STOP_LIMIT_MS + 7000);
    child.once('error', reject);
    child.once('close', (code, exitSignal) => {
      clearInterval(poll);
      clearTimeout(timeout);
      const elapsed = performance.now() - stoppedAt;
      try {
        assert.equal(exitSignal, null, logs);
        assert.equal(code, 0, logs);
        assert.ok(elapsed < WORKER_STOP_LIMIT_MS, `停止耗时 ${elapsed}ms\n${logs}`);
        resolve({ logs, calls, elapsed });
      } catch (error) { reject(error); }
    });
  });
}

function rows(cards) {
  return fs.readFileSync(path.join(cards, 'events-index.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

function readCards(cards) {
  const directory = path.join(cards, '事件卡');
  return fs.readdirSync(directory).sort().map(name => [name, fs.readFileSync(path.join(directory, name))]);
}

const progressed = event => event.logs?.includes('[event-worker] 推进 ');

test('事件 worker 在途正文读体收到 SIGTERM，检查点可续跑且卡片逐字节一致', async t => {
  const directory = temp(t);
  const interrupted = path.join(directory, 'interrupted');
  const control = path.join(directory, 'control');
  const { cards, state } = seed(interrupted);
  const { cards: controlCards } = seed(control);
  const stopped = await launch(interrupted, 'card', event => event.stage === 'card');
  assert.ok(fs.existsSync(path.join(interrupted, 'aborted')), '供应商正文读体未收到取消信号');
  assert.equal(fs.readFileSync(path.join(interrupted, 'aborted'), 'utf8'), 'card');
  assert.deepEqual(stopped.calls.map(call => call.stage), ['plan', 'selection', 'card']);
  assert.ok(stopped.calls.every(call => call.station.startsWith('station-a.')));
  assert.match(stopped.logs, /放弃 事件正文模型请求｜检查点 .*选材已完成至轮次 0/);
  assert.doesNotMatch(stopped.logs, /failed|生成失败|本轮失败|换下一档/);
  assert.deepEqual(readCards(cards), []);
  assert.deepEqual(rows(cards).map(row => row.type), [
    'event-plan', 'event-attempt', 'event-selection', 'event-attempt-cancelled',
  ]);
  assert.equal(fs.existsSync(path.join(state, 'worker.lock')), false);
  assert.equal(fs.existsSync(path.join(cards, '.events-index-write.lock')), false);

  const resumed = await launch(interrupted, null, progressed);
  const uninterrupted = await launch(control, null, progressed);
  assert.deepEqual(resumed.calls.map(call => call.stage), ['card']);
  assert.deepEqual(uninterrupted.calls.map(call => call.stage), ['plan', 'selection', 'card']);
  assert.equal(readCards(cards).length, 1);
  assert.deepEqual(readCards(cards), readCards(controlCards));
  assert.deepEqual(rows(cards).find(row => row.type === 'event-card'), rows(controlCards).find(row => row.type === 'event-card'));
  const result = rows(cards).find(row => row.type === 'event-attempt-result');
  assert.equal(result.completed, true);
  assert.equal(result.number, 1);
  assert.notEqual(result.attemptId, rows(cards).find(row => row.type === 'event-attempt-cancelled').attemptId);
  t.diagnostic(`在途停止 ${stopped.elapsed.toFixed(1)} ms，重启及对照卡片各一份`);
});

test('事件 worker 空闲时收到 SIGTERM，沿用退出码和锁释放行为', async t => {
  const root = path.join(temp(t), 'idle');
  const { cards, state } = seed(root, true);
  const idle = event => event.logs?.includes('[event-worker] 已启动') && fs.existsSync(path.join(state, EVENT_ACTIVITY_FILE));
  const result = await launch(root, null, idle);
  assert.match(result.logs, /收到 SIGTERM，等手上这一步做完再退出/);
  assert.doesNotMatch(result.logs, /放弃/);
  assert.deepEqual(result.calls, []);
  assert.equal(fs.existsSync(path.join(state, 'worker.lock')), false);
  assert.equal(fs.existsSync(path.join(cards, 'events-index.jsonl')), false);
});

test('正文在途时活动文件换名失败，仍等取消行提交以后退出', async t => {
  const root = path.join(temp(t), 'activity');
  const { cards, state } = seed(root);
  const activity = path.join(state, EVENT_ACTIVITY_FILE);
  const stopped = await launch(root, 'card', event => {
    if (event.stage !== 'card') return false;
    fs.unlinkSync(activity);
    fs.mkdirSync(activity);
    return true;
  });
  assert.match(stopped.logs, /活动状态不可发布/);
  assert.doesNotMatch(stopped.logs, /退出收尾失败/);
  assert.equal(rows(cards).at(-1).type, 'event-attempt-cancelled');
  assert.equal(fs.existsSync(path.join(state, 'worker.lock')), false);
  assert.deepEqual(fs.readdirSync(state).filter(name => name.startsWith('activity.json.tmp')), []);
});

test('同名目录持续挡住启动和忙态发布，写卡仍能完成', async t => {
  const root = path.join(temp(t), 'activity');
  const { cards, state } = seed(root);
  fs.mkdirSync(path.join(state, EVENT_ACTIVITY_FILE), { recursive: true });
  const result = await launch(root, null, progressed);
  assert.equal(result.logs.match(/活动状态不可发布/g)?.length, 1);
  assert.equal(rows(cards).at(-1).completed, true);
  assert.equal(readCards(cards).length, 1);
});

for (const heldUntilExit of [false, true]) {
  test(`索引锁${heldUntilExit ? '持有至退出后确认耐久票据' : '短暂争用后在预算内补交取消行'}`, async t => {
    const root = path.join(temp(t), 'contention');
    const { cards } = seed(root);
    let lock;
    let release;
    try {
      const stopped = await launch(root, 'card', event => {
        if (event.stage !== 'card') return false;
        lock = acquireInstanceLock(path.join(cards, '.events-index-write.lock'));
        if (!heldUntilExit) release = setTimeout(() => lock.release(), 300);
        return true;
      });
      assert.equal(fs.readFileSync(path.join(root, 'aborted'), 'utf8'), 'card');
      t.diagnostic(`停机 ${stopped.elapsed.toFixed(1)} ms`);
    } finally {
      clearTimeout(release);
      lock?.release();
    }
    const index = rows(cards);
    const receipts = path.join(cards, '.event-attempt-stops');
    const { attemptId } = index.find(row => row.type === 'event-attempt');
    const receipt = path.join(receipts, attemptId + '.json');
    assert.equal(fs.existsSync(receipt), heldUntilExit);
    assert.equal(index.filter(row => row.type === 'event-attempt-cancelled').length, heldUntilExit ? 0 : 1);
    const savedReceipt = heldUntilExit && fs.readFileSync(receipt);
    const restarted = await launch(root, null, progressed);
    assert.deepEqual(restarted.calls.map(call => call.stage), ['card']);
    const confirmed = rows(cards).filter(row => row.type === 'event-attempt-cancelled');
    assert.deepEqual(confirmed.map(row => row.attemptId), [attemptId]);
    assert.equal(rows(cards).at(-1).number, 1);
    assert.equal(readCards(cards).length, 1);
    if (heldUntilExit) {
      // 模拟确认行已追加、票据还未来得及删除就退出。
      fs.writeFileSync(receipt, savedReceipt);
      const store = new EventCardStore({ directory: cards });
      store.recoverEventAttemptCancellations();
      assert.equal(fs.existsSync(receipt), false);
      assert.deepEqual(rows(cards).filter(row => row.type === 'event-attempt-cancelled'), confirmed);
    }
  });
}

test('索引恢复到较早截面后保留孤立票据并继续确认同目录其他事件', async t => {
  const directory = path.join(temp(t), 'cards');
  const logs = [];
  const store = new EventCardStore({ directory, log: line => logs.push(line) });
  const day = '2026-12-01', attemptDay = '2026-12-02';
  const valid = store.beginEventAttempt(day, 'EVT-valid', attemptDay);
  const snapshot = fs.readFileSync(store.indexFile);
  const orphan = store.beginEventAttempt(day, 'EVT-orphan', attemptDay);
  const lock = acquireInstanceLock(path.join(directory, '.events-index-write.lock'));
  try {
    await store.cancelEventAttempt(orphan);
    await store.cancelEventAttempt(valid);
  } finally { lock.release(); }
  const receipts = path.join(directory, '.event-attempt-stops');
  const orphanPath = path.join(receipts, orphan.attemptId + '.json');
  const original = fs.readFileSync(orphanPath);
  fs.writeFileSync(store.indexFile, snapshot);
  const reopened = new EventCardStore({ directory, log: line => logs.push(line) });
  for (const id of ['EVT-other-1', 'EVT-other-2']) {
    const attempt = reopened.beginEventAttempt(day, id, attemptDay);
    assert.equal(attempt.number, 1);
    reopened.finishEventAttempt(attempt, true);
  }
  assert.equal(reopened.beginEventAttempt(day, orphan.eventId, attemptDay), null);
  assert.deepEqual(reopened.revisions().filter(row => row.type === 'event-attempt-cancelled')
    .map(row => row.attemptId), [valid.attemptId]);
  assert.deepEqual(fs.readdirSync(receipts), [path.basename(orphanPath)]);
  assert.deepEqual(fs.readFileSync(orphanPath), original);
  assert.match(logs.join('\n'), new RegExp(orphan.attemptId));
  assert.deepEqual(reopened.recoverEventAttemptCancellations({ report: true }), {
    confirmed: 0, unresolved: [{ attemptId: orphan.attemptId, reason: '事件中止票据找不到尝试起始行' }],
  });
});

test('查历史停机只记录处理日、步骤、尝试哈希，标题仍留在索引', async t => {
  const root = path.join(temp(t), 'history');
  const { cards } = seed(root);
  const stopped = await launch(root, 'history-turns', event => event.stage === 'history-turns');
  const index = rows(cards);
  const attempt = index.find(row => row.type === 'event-attempt');
  const title = index[0].items[0].title;
  const line = stopped.logs.split('\n').find(text => text.includes('放弃 事件证据读取'));
  assert.ok(line?.includes(`${attempt.attemptDay} ${attempt.attemptId}`), stopped.logs);
  assert.ok(!stopped.logs.includes(title), '停机诊断暴露生成的标题');
  assert.equal(index.at(-1).type, 'event-attempt-cancelled');
});

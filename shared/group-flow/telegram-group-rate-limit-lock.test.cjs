// SPDX-License-Identifier: AGPL-3.0-only
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
  acquireLock,
  releaseLock,
  sendWithFamilyGroupRateLimit,
  FAMILY_GROUP_ID,
} = require('./telegram-group-rate-limit.cjs');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sr-lock-'));
const ownerFiles = (lockPath) => fs.readdirSync(lockPath).filter((name) => name.startsWith('owner.'));

test('正常拿锁与释放', async () => {
  const dir = tmp();
  try {
    const lock = path.join(dir, 'x.lock');
    const token = await acquireLock(lock);
    assert.match(token, /^\d+-/);
    assert.deepEqual(ownerFiles(lock), [`owner.${token}`]);
    assert.deepEqual(releaseLock(lock, token), { released: true });
    assert.deepEqual(ownerFiles(lock), [], '释放只移除 owner marker，留下无主 tombstone');
    const next = await acquireLock(lock);
    assert.notEqual(next, token, '下一位应立即回收 tombstone 并获得新 lease');
    assert.deepEqual(releaseLock(lock, next), { released: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('活 owner 持锁超过 staleMs 时由 heartbeat 续租，不会被误抢', async (t) => {
  const dir = tmp();
  const lock = path.join(dir, 'x.lock');
  const lease = { staleMs: 90, heartbeatMs: 20 };
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() });
  let first, second;
  try {
    first = await acquireLock(lock, lease);
    // 新文件的 mtime 来自内核时钟，先把初始租期置于测试时钟上。
    const started = new Date();
    fs.utimesSync(path.join(lock, `owner.${first}`), started, started);
    for (let elapsed = 0; elapsed < 150; elapsed += 5) t.mock.timers.tick(5);

    const attempt = acquireLock(lock, lease).then((token) => { second = token; });
    // 5 ms 同时覆盖 20 ms 续租与 25 ms 重查的到点次序。
    for (let elapsed = 0; elapsed < 120; elapsed += 5) {
      t.mock.timers.tick(5);
      await Promise.resolve();
    }
    assert.equal(second, undefined, '持续续租的合法 owner 不应被 stale TTL 抢占');
    assert.deepEqual(ownerFiles(lock), [`owner.${first}`]);

    assert.deepEqual(releaseLock(lock, first), { released: true });
    t.mock.timers.tick(25);
    await attempt;
    assert.notEqual(second, first);
    assert.deepEqual(releaseLock(lock, second), { released: true });
  } finally {
    if (first) releaseLock(lock, first);
    if (second) releaseLock(lock, second);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('跨进程 owner 的 heartbeat 同样阻止误抢', async (t) => {
  const dir = tmp();
  const lock = path.join(dir, 'cross-process.lock');
  const lease = { staleMs: 90, heartbeatMs: 20 };
  const now = Date.now();
  const script = `
    const fs = require('node:fs');
    const { mock } = require('node:test');
    const [modulePath, lock, now, options] = process.argv.slice(1);
    const { acquireLock, releaseLock } = require(modulePath);
    mock.timers.enable({ apis: ['Date', 'setInterval'], now: Number(now) });
    (async () => {
      const token = await acquireLock(lock, JSON.parse(options));
      const started = new Date();
      fs.utimesSync(lock + '/owner.' + token, started, started);
      process.on('message', ({ advance, release }) => {
        if (release) {
          process.send(releaseLock(lock, token), () => process.disconnect());
        } else {
          for (let elapsed = 0; elapsed < advance; elapsed += 5) mock.timers.tick(5);
          process.send({ now: Date.now() });
        }
      });
      process.send({ token });
    })().catch(error => { console.error(error); process.exitCode = 1; process.disconnect(); });
  `;
  const child = childProcess.spawn(process.execPath, [
    '-e', script, path.join(__dirname, 'telegram-group-rate-limit.cjs'), lock, String(now), JSON.stringify(lease),
  ], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const closed = once(child, 'close');
  let second;
  async function reply(signal) {
    return Promise.race([
      once(child, 'message', { signal }).then(([message]) => message),
      closed.then(([code, reason]) => assert.fail(`续租子进程未回复就退出：${code} ${reason}`)),
    ]);
  }
  async function advance(ms) {
    const next = reply();
    child.send({ advance: ms });
    assert.deepEqual(await next, { now: Date.now() + ms });
    t.mock.timers.tick(ms);
    await Promise.resolve();
  }

  try {
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now });
    const { token: first } = await reply(AbortSignal.timeout(1000));
    assert.match(first, new RegExp(`^${child.pid}-`));
    await advance(140);
    assert.equal(Math.round(fs.statSync(path.join(lock, `owner.${first}`)).mtimeMs), now + 140);
    const attempt = acquireLock(lock, lease).then((token) => { second = token; });
    for (let elapsed = 0; elapsed < 100; elapsed += 25) {
      await advance(25);
      assert.equal(second, undefined, '子进程续租期间，父进程必须继续等锁');
      assert.deepEqual(ownerFiles(lock), [`owner.${first}`]);
    }

    const released = reply();
    child.send({ release: true });
    assert.deepEqual(await released, { released: true });
    t.mock.timers.tick(25);
    await attempt;
    assert.notEqual(second, first);
    assert.deepEqual(releaseLock(lock, second), { released: true });
    assert.deepEqual(await closed, [0, null]);
  } finally {
    if (second) releaseLock(lock, second);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('heartbeat 停止后允许原子抢占，旧 owner 的 release 不会删除新锁', async () => {
  const dir = tmp();
  try {
    const lock = path.join(dir, 'x.lock');
    const first = await acquireLock(lock, { staleMs: 70, heartbeatMs: 0 });
    await delay(100);
    const second = await acquireLock(lock, { staleMs: 70, heartbeatMs: 20 });
    assert.notEqual(second, first);
    assert.deepEqual(releaseLock(lock, first), { released: false, reason: 'stolen' });
    assert.deepEqual(ownerFiles(lock), [`owner.${second}`], '新 owner 的权威锁必须仍在');
    assert.deepEqual(releaseLock(lock, second), { released: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('已死的 legacy owner 立即回收，不等待 stale TTL', async () => {
  const dir = tmp();
  try {
    const lock = path.join(dir, 'x.lock');
    fs.mkdirSync(lock);
    const gone = childProcess.spawnSync('/usr/bin/true', []);
    fs.writeFileSync(path.join(lock, 'owner'), `${gone.pid}-legacy`);

    const started = Date.now();
    const token = await acquireLock(lock, { staleMs: 10000, heartbeatMs: 20 });
    assert.ok(Date.now() - started < 1000, '死 owner 应立即回收');
    assert.deepEqual(ownerFiles(lock), [`owner.${token}`]);
    assert.deepEqual(releaseLock(lock, token), { released: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('无法识别的 legacy owner 保守等待，过 stale TTL 后仍可回收', async (t) => {
  const dir = tmp();
  try {
    const lock = path.join(dir, 'x.lock');
    const legacyOwner = path.join(lock, 'owner');
    fs.mkdirSync(lock);
    fs.writeFileSync(legacyOwner, 'legacy-token-without-pid');

    const started = new Date();
    fs.utimesSync(legacyOwner, started, started);
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: started.getTime() });
    let acquired = false;
    const attempt = acquireLock(lock, { staleMs: 180, heartbeatMs: 20 }).then((token) => {
      acquired = true;
      return token;
    });
    for (let elapsed = 0; elapsed < 80; elapsed += 5) {
      t.mock.timers.tick(5);
      await Promise.resolve();
    }
    assert.equal(acquired, false, '无法验活时不能立即误抢');

    const old = new Date(Date.now() - 1000);
    fs.utimesSync(legacyOwner, old, old);
    t.mock.timers.tick(25);
    const token = await attempt;
    assert.equal(acquired, true);
    assert.deepEqual(releaseLock(lock, token), { released: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('owner 文件写入失败时不会遗留权威锁目录', async () => {
  const dir = tmp();
  const originalWriteFileSync = fs.writeFileSync;
  try {
    const lock = path.join(dir, 'x.lock');
    fs.writeFileSync = function patchedWriteFileSync(file, ...args) {
      if (path.basename(String(file)).startsWith('owner.')) {
        const error = new Error('simulated owner write failure');
        error.code = 'EIO';
        throw error;
      }
      return originalWriteFileSync.call(this, file, ...args);
    };
    await assert.rejects(acquireLock(lock), /simulated owner write failure/);
    assert.equal(fs.existsSync(lock), false, '失败的半成品不能占住权威锁路径');
  } finally {
    fs.writeFileSync = originalWriteFileSync;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('端到端：群限流仍返回真实发送结果并清理锁', async () => {
  const dir = tmp();
  try {
    let sends = 0;
    const result = await sendWithFamilyGroupRateLimit(
      FAMILY_GROUP_ID,
      async () => { sends += 1; return { message_id: 5 }; },
      { stateDir: dir, intervalMs: 1, log() {} },
    );
    assert.deepEqual(result, { message_id: 5 });
    assert.equal(sends, 1);
    const locks = fs.readdirSync(dir).filter((name) => name.endsWith('.lock'));
    assert.equal(locks.length, 1);
    assert.deepEqual(ownerFiles(path.join(dir, locks[0])), [], '发送完成后不应残留活 owner');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('其余群仍然直通，不创建限流状态', async () => {
  const dir = tmp();
  try {
    const result = await sendWithFamilyGroupRateLimit('-999', async () => 'ok', { stateDir: dir });
    assert.equal(result, 'ok');
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const { supervise, superviseRuntime } = require('../../../apps/supervisor/processes.cjs');
const { launchRuntimeChild } = require('../../../apps/supervisor/index.cjs');
const { listenControl, handleControl, controlDirectory } = require('../../../apps/supervisor/control-server.cjs');
const { createEngineControl } = require('../../../services/console/server/engine.cjs');

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.signals = [];
  child.kill = signal => { child.signals.push(signal); };
  child.close = code => {
    child.emit('exit', code);
    child.stdout.end();
    child.stderr.end();
    child.emit('close', code);
  };
  return child;
}

test('崩溃退避、恢复计数、日志前缀、发信号和超时强退', async () => {
  const launched = [];
  const timers = new Set();
  const log = [];
  let time = 0;
  const process = supervise({ name: 'engine', now: () => time, log: line => log.push(line),
    launch() { const child = fakeChild(); launched.push(child); return child; },
    schedule(run, ms) { const timer = { run, ms }; timers.add(timer); return timer; },
    cancel: timer => timers.delete(timer),
  });
  function runTimer(ms) {
    const timer = [...timers].find(timer => timer.ms === ms);
    assert(timer, `缺少 ${ms} 毫秒定时器`);
    timers.delete(timer);
    time += ms;
    timer.run();
  }
  process.start();
  process.start();
  assert.equal(launched.length, 1);
  launched[0].emit('spawn');
  assert.equal(process.status().state, 'running');
  launched[0].stdout.write('一\n二\n');
  launched[0].close(1);
  assert.equal(process.status().state, 'stopped');
  runTimer(500);
  launched[1].emit('error', Error('失败的启动'));
  launched[1].close(-1);
  runTimer(1000);
  time += 60_000;
  launched[2].close(1);
  runTimer(500);
  assert.equal(launched.length, 4);
  const done = process.stop('SIGINT');
  runTimer(105_000);
  assert.deepEqual(launched[3].signals, ['SIGINT', 'SIGKILL']);
  launched[3].close(0);
  await done;
  assert.equal(timers.size, 0);
  assert.deepEqual(log.slice(0, 2), ['[engine] 一', '[engine] 二']);
  assert(log.every(line => line.startsWith('[engine] ')));
});

test('首次只起控制台，重启合并调用并排空桥，停机不再拉起', async () => {
  const trace = [];
  const service = name => ({
    start: () => trace.push('start ' + name),
    stop: async signal => trace.push(`stop ${name} ${signal}`),
    status: () => ({ state: 'stopped' }),
  });
  const runtime = superviseRuntime({ engine: service('engine'), bridge: service('bridge'),
    workers: [service('worker')], console: service('console') });
  runtime.start({ configured: false });
  assert.deepEqual(trace, ['start console']);
  const restarted = runtime.restart();
  assert.equal(runtime.restart(), restarted);
  assert.deepEqual(await restarted, { restarted: true });
  assert.deepEqual(trace.slice(1), [
    'stop worker SIGTERM', 'stop bridge SIGTERM', 'stop engine SIGTERM',
    'start engine', 'start worker', 'start bridge',
  ]);
  const interrupted = runtime.restart();
  await runtime.stop('SIGINT');
  await assert.rejects(interrupted, /退出/u);
  assert.throws(() => runtime.restart(), /退出/u);
  assert(trace.includes('stop console SIGINT'));
  assert.equal(trace.filter(item => item === 'start engine').length, 1);
});

test('监督只将部署变量和子进程实际需要的配置交给子进程', () => {
  const env = {
    PATH: '/example/bin',
    AGENT_DEPLOY_ROOT: '/example/runtime',
    AGENT_DEPLOY_PROFILE: 'example',
    CONSOLE_SUPERVISOR_SOCKET: '/example/run/control.sock',
    CONSOLE_PORT: '8787',
    CONSOLE_TELEGRAM_API_BASE: 'https://bot.example.invalid',
    PROJECT_BOT_LIMITS_FILE: '/example/runtime/custom-limits.json',
    OPENROUTER_API_KEY: 'fixture model credential',
    BOT_TOKEN: 'fixture bot credential',
    UNRELATED_SERVICE_TOKEN: 'fixture unrelated credential',
    NODE_OPTIONS: '--trace-warnings',
  };
  const capture = (program, args, options) => {
    assert.equal(program, process.execPath);
    assert.deepEqual(args, ['/example/entry.cjs']);
    assert.equal(options.cwd, '/example/runtime');
    return options.env;
  };
  const ipc = launchRuntimeChild('/example/runtime', 'bridge', '/example/entry.cjs',
    (_program, _args, options) => options.stdio, env);
  assert.equal(ipc[3], 'ipc');
  const run = name => launchRuntimeChild('/example/runtime', name, '/example/entry.cjs', capture, env);
  const consoleEnv = run('console');
  assert.equal(consoleEnv.CONSOLE_SUPERVISOR_SOCKET, env.CONSOLE_SUPERVISOR_SOCKET);
  assert.equal(consoleEnv.OPENROUTER_API_KEY, env.OPENROUTER_API_KEY);
  for (const name of ['console', 'bridge', 'engine', 'memory-worker', 'event-worker', 'status-worker']) {
    const child = run(name);
    for (const key of ['PATH', 'AGENT_DEPLOY_ROOT', 'AGENT_DEPLOY_PROFILE', 'CONSOLE_TELEGRAM_API_BASE']) {
      assert.equal(child[key], env[key]);
    }
    for (const key of ['UNRELATED_SERVICE_TOKEN', 'BOT_TOKEN', 'NODE_OPTIONS']) assert(!Object.hasOwn(child, key));
    if (name !== 'console') assert(!Object.hasOwn(child, 'CONSOLE_SUPERVISOR_SOCKET'));
    assert.equal(child.PROJECT_BOT_LIMITS_FILE, ['console', 'bridge'].includes(name) ? env.PROJECT_BOT_LIMITS_FILE : undefined);
  }
});

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-supervisor-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('Unix 目录权限及固定操作命令通过协议处理器验证', async t => {
  const root = temp(t);
  const directory = path.join(root, 'control');
  const file = path.join(directory, 'socket');
  controlDirectory(file);
  assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  fs.chmodSync(directory, 0o755);
  assert.throws(() => controlDirectory(file), /0700/u);
  const link = path.join(root, 'alias');
  fs.symlinkSync(directory, link);
  assert.throws(() => controlDirectory(path.join(link, 'socket')), /0700/u);

  const operations = { status: () => ({ state: 'running' }), async restart() { return { restarted: true }; } };
  async function request(...chunks) {
    return new Promise(resolve => {
      const socket = new EventEmitter();
      socket.setEncoding = () => {};
      socket.setTimeout = () => {};
      socket.end = value => resolve(JSON.parse(value));
      socket.destroy = () => resolve(null);
      handleControl(socket, operations);
      for (const chunk of chunks) socket.emit('data', chunk);
    });
  }
  assert.deepEqual(await request('sta', 'tus\n'), { state: 'running' });
  assert.deepEqual(await request('restart\n'), { restarted: true });
  assert.deepEqual(await request('restart bridge\n'), { error: 'operation_failed' });
  assert.deepEqual(await request('restart\nstatus\n'), { error: 'operation_failed' });
  assert.equal(await request('x'.repeat(33)), null);
});

test('监听成功后将控制端点从默认模式收紧为 0600', async t => {
  const file = path.join(temp(t), 'sock');
  t.mock.method(net, 'createServer', () => {
    const server = new EventEmitter();
    server.listen = socketPath => {
      fs.writeFileSync(socketPath, '', { mode: 0o666 });
      setImmediate(() => server.emit('listening'));
    };
    server.close = callback => { fs.unlinkSync(file); callback?.(); };
    return server;
  });
  const close = await listenControl(file, {});
  try {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally {
    await close();
  }
});

test('真实 Unix socket 0600 与控制台适配器往返', async t => {
  const file = path.join(temp(t), 'sock');
  let restarts = 0;
  let close;
  try {
    close = await listenControl(file, { status: () => ({ state: 'running', since: '2026-12-01T00:00:00Z' }),
      restart: () => ({ restarted: ++restarts === 1 }) });
  } catch (error) {
    if (['EACCES', 'EPERM'].includes(error.code)) return t.skip('沙箱禁止 Unix socket 监听');
    throw error;
  }
  try {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.throws(() => createEngineControl({ adapter: 'supervisor', socketPath: 'relative' }));
    const control = createEngineControl({ adapter: 'supervisor', socketPath: file });
    assert.deepEqual(await control.status(), { state: 'running', since: '2026-12-01T00:00:00.000Z', adapter: 'supervisor' });
    assert.deepEqual(await control.restart(), { restarted: true });
    await assert.rejects(control.restart());
    assert.equal(restarts, 2);
  } finally {
    await close();
  }
  assert(!fs.existsSync(file));
});

test('引擎运行时，只有当前桥确认轮询才显示收信，退出就清除', () => {
  const child = fakeChild();
  const bridge = supervise({ name: 'bridge', launch: () => child, schedule: () => 1, log() {} });
  const runtime = superviseRuntime({ bridge, workers: [], engine: { status: () => ({ state: 'running' }) } });
  bridge.start();
  child.emit('spawn');
  assert.deepEqual(runtime.status(), { state: 'running', receiving: false });
  child.emit('message', { type: 'telegram-receiving', receiving: true });
  assert.equal(runtime.status().receiving, true);
  child.emit('message', { type: 'telegram-receiving', receiving: false });
  assert.equal(runtime.status().receiving, false);
  child.emit('message', { type: 'telegram-receiving', receiving: true });
  child.close(1);
  assert.deepEqual(runtime.status(), { state: 'running', receiving: false });
});

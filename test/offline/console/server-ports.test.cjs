// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Duplex } = require('node:stream');
const { handleControl } = require('../../../apps/supervisor/control-server.cjs');
const { createConsoleClient } = require('../../helpers/console-http.cjs');
const { createStationLibrary } = require('../../helpers/console-memory-ports.cjs');

const clock = '2026-01-01T00:00:00Z';
const stdout = '合成宿主标准输出';
const stderr = '合成宿主标准错误';
const diagnostics = '合成宿主执行错误';
const instructions = { restarted: false, instructions: 'Restart the engine using your deployment service manager.' };
const restartError = { error: { code: 'internal', message: 'The console could not complete the request. Check the server configuration.' } };
const runOptions = { timeout: 30_000, maxBuffer: 64 * 1024, shell: false };

function hostProfiles() {
  const unit = 'fixture-engine.service';
  const target = 'gui/501/org.example.fixture-engine';
  const socketPath = '/example/run/host-control.sock';
  const command = '/example/bin/fixture-engine';
  const status = [command, 'read state'];
  const restart = [command, 'restart engine', 'literal; argument'];
  const jsonState = (state, since) => ({ state, since, hostOutput: stdout });
  const textStates = (running, stopped, unknown) =>
    Object.fromEntries(Object.entries({ running, stopped, unknown, malformed: '' })
      .map(([scenario, value]) => [scenario, value + '\n' + stdout]));
  return [
    { adapter: 'none' },
    { adapter: 'command', config: { status, restart }, status, restart, since: clock,
      replies: {
        running: JSON.stringify(jsonState('running', clock)),
        stopped: JSON.stringify(jsonState('stopped', 'invalid date')),
        unknown: JSON.stringify(jsonState('unrecognized', null)),
        malformed: stdout,
      } },
    { adapter: 'systemd', config: { unit }, since: clock,
      status: ['/usr/bin/systemctl', 'show', '--property=ActiveState', '--property=ActiveEnterTimestamp', '--', unit],
      restart: ['/usr/bin/systemctl', 'restart', '--', unit],
      replies: textStates(`ActiveState=active\nActiveEnterTimestamp=${clock}`,
        `ActiveState=failed\nActiveEnterTimestamp=${clock}`, 'ActiveState=activating') },
    { adapter: 'launchd', config: { target },
      status: ['/bin/launchctl', 'print', target],
      restart: ['/bin/launchctl', 'kickstart', '-k', target],
      replies: textStates('  state = running', '  state = not running', '  state = waiting') },
    { adapter: 'supervisor', config: { socketPath }, since: clock,
      replies: { running: { ...jsonState('running', clock), receiving: true }, stopped: jsonState('stopped', null),
        unknown: jsonState('unrecognized', 'invalid date'), malformed: null } },
  ];
}

function connectSupervisor(operations, record) {
  const peer = new EventEmitter();
  const socket = new Duplex({
    allowHalfOpen: false,
    read() {},
    write(chunk, _encoding, callback) {
      const frame = chunk.toString();
      record(frame);
      peer.emit('data', frame);
      callback();
    },
  });
  peer.setEncoding = () => {};
  peer.setTimeout = () => {};
  peer.end = frame => {
    socket.push(frame);
    socket.push(null);
  };
  peer.destroy = () => socket.destroy();
  handleControl(peer, operations);
  queueMicrotask(() => socket.emit('connect'));
  return socket;
}

test('五档引擎控制共用状态、重启及宿主命令隔离契约', { timeout: 30_000 }, async t => {
  let connect;
  t.mock.method(net, 'createConnection', (...args) => connect(...args));
  const { createEngineControl } = require('../../../services/console/server/engine.cjs');
  const { fixture, authenticate, bytes, api } = require('../../helpers/console-server-fixture.cjs');

  for (const profile of hostProfiles()) {
    const { adapter, config, status, restart, since, replies } = profile;
    await t.test(adapter, async t => {
      const f = fixture(t);
      const calls = [];
      const hostError = command => Object.assign(new Error(`${diagnostics}: ${command}`), { cmd: command, stdout, stderr });
      let scenario;
      let restartFails = false;
      function readStatus() {
        if (scenario === 'unavailable') throw hostError(status?.join(' ') ?? config.socketPath);
        return replies[scenario];
      }
      function restartHost() {
        if (restartFails) throw hostError(restart?.join(' ') ?? config.socketPath);
        return { restarted: true, hostOutput: stdout };
      }
      connect = socketPath => connectSupervisor({ status: readStatus, restart: restartHost },
        frame => calls.push({ socketPath, frame }));
      async function run(binary, args, options) {
        calls.push({ binary, args, options });
        if (args[0] === restart?.[1]) {
          restartHost();
          return { stdout, stderr };
        }
        return { stdout: readStatus(), stderr };
      }

      function checkCall(action, argv) {
        const expected = argv ? [{ binary: argv[0], args: argv.slice(1), options: runOptions }]
          : adapter === 'supervisor' ? [{ socketPath: config.socketPath, frame: action + '\n' }] : [];
        assert.deepEqual(calls.splice(0), expected);
      }

      const engine = createEngineControl({ adapter, ...config }, run);
      const client = await createConsoleClient(t, f.server({ engine }));
      await authenticate(client, bytes(f.codeFile).trim());
      for (const fixtureState of ['running', 'stopped', 'unknown', 'malformed', 'unavailable']) {
        scenario = fixtureState;
        const state = replies && ['running', 'stopped'].includes(scenario) ? scenario : 'unknown';
        const timestamp = state === 'running' && since ? new Date(since).toISOString() : null;
        assert.deepEqual(await api(client, 'GET', '/engine/status'),
          { state, since: timestamp, adapter, ...(adapter === 'supervisor' && state === 'running' && { receiving: true }) }, scenario);
        checkCall('status', status);
      }
      for (const failure of [false, true, false]) {
        restartFails = failure;
        const configured = adapter !== 'none';
        const rejected = configured && failure;
        const expected = configured ? (rejected ? restartError : { restarted: true }) : instructions;
        assert.deepEqual(await api(client, 'POST', '/engine/restart', { command: '忽略请求里的命令' },
          rejected ? 500 : 200), expected);
        checkCall('restart', restart);
      }
      const output = JSON.stringify([client.output, f.log, f.logError]);
      const hostDetails = [stdout, stderr, diagnostics, '忽略请求里的命令',
        status?.join(' '), restart?.join(' '), restart?.[0], config?.unit, config?.target, config?.socketPath];
      for (const detail of hostDetails.filter(Boolean)) {
        assert.ok(!output.includes(detail), `控制台回显了宿主细节：${detail}`);
      }
      assert.deepEqual(f.logError, adapter === 'none' ? [] : ['请求处理失败。']);
    });
  }
});

test('固定命令用真实子进程逐字传参，允许省略状态命令', async t => {
  const { createEngineControl } = require('../../../services/console/server/engine.cjs');
  const { fixture, json } = require('../../helpers/console-server-fixture.cjs');
  const f = fixture(t);
  const history = path.join(f.root, 'command-args.json');
  const fixtureCommand = path.join(f.root, 'fake-command.cjs');
  fs.writeFileSync(fixtureCommand, "const fs = require('node:fs');\n"
    + "const [file, ...args] = process.argv.slice(2);\nfs.writeFileSync(file, JSON.stringify(args));\n"
    + 'console.log(JSON.stringify({state:"running",since:"2026-01-01T00:00:00Z"}));\n');
  const fixed = ['two words', 'literal; argument'];
  const command = createEngineControl({ adapter: 'command',
    status: [process.execPath, fixtureCommand, history, 'status'],
    restart: [process.execPath, fixtureCommand, history, ...fixed] });
  assert.deepEqual(await command.status(), { state: 'running', since: '2026-01-01T00:00:00.000Z', adapter: 'command' });
  assert.deepEqual(await command.restart('ignored request value'), { restarted: true });
  assert.deepEqual(json(history), fixed);
  assert.throws(() => createEngineControl({ adapter: 'command', restart: ['node', fixtureCommand] }));

  const restartOnly = createEngineControl({ adapter: 'command', restart: [process.execPath] }, assert.fail);
  assert.deepEqual(await restartOnly.status(), { state: 'unknown', since: null, adapter: 'command' });
});

test('缺少线路库时列出文件并提示重新获取完整包', t => {
  const { project } = require('../../helpers/console-server-fixture.cjs');
  const dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'missing-module-'));
  t.after(() => dir.remove());
  const preload = path.join(dir.path, 'missing.cjs');
  fs.writeFileSync(preload, `const fs = require('node:fs');
    const exists = fs.existsSync;
    fs.existsSync = file => !String(file).endsWith('core/config/chain-settings.js') && exists(file);`);
  const result = spawnSync(process.execPath, ['--require', preload, 'apps/console/index.cjs'], {
    cwd: project, encoding: 'utf8', env: { PATH: process.env.PATH, OPENSSL_CONF: '/dev/null' },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /core\/config\/chain-settings\.js.*完整.*包/u);
  assert.doesNotMatch(result.stderr, /第.*批/u);
});

const startupFailures = [
  ['无效引擎档案', null, '控制台无法启动。请检查部署选择、部署目录、实例锁和监听或引擎档案。',
    'The console could not start. Check the deployment selection, deployment directory, instance lock, and listener or engine profile.'],
  ['地址占用', 'EADDRINUSE', '控制台无法监听（地址已被占用）。请释放 127.0.0.1:8787 或修改 deployProfile.console.port 后重试。',
    'The console cannot listen because the address is already in use. Free 127.0.0.1:8787 or change deployProfile.console.port and retry.'],
  ['其他监听错误', 'EACCES', '控制台无法监听（EACCES）127.0.0.1:8787，请检查地址、端口和运行环境的监听权限。',
    'The console cannot listen on 127.0.0.1:8787. Check the address, port and permission to listen.'],
];

test('原生远程档案缺 publicOrigin 时启动给出中英操作提示', t => {
  const { project } = require('../../helpers/console-server-fixture.cjs');
  const directory = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'console-origin-'));
  t.after(() => directory.remove());
  const root = directory.path;
  const profile = path.join(root, 'profile.cjs');
  const preload = path.join(root, 'listen.cjs');
  fs.writeFileSync(preload, `require('node:net').Server.prototype.listen = function (port, host, ready) {
    this.address = () => ({ port, address: host });
    process.nextTick(ready);
    process.nextTick(() => this.emit('close'));
    return this;
  };`);
  for (const [settings, tell] of [
    [{ host: '0.0.0.0', allowRemote: true }, true],
    [{ host: '0.0.0.0', allowRemote: true, publicOrigin: 'http://192.0.2.20:8787' }, false],
    [{ host: '127.0.0.1' }, false],
  ]) {
    fs.writeFileSync(profile, `const example = require(${JSON.stringify(path.join(project, 'deploy/profiles/example/index.cjs'))});
      module.exports = { deployProfile: { ...example.deployProfile, console: ${JSON.stringify(settings)} } };`);
    const result = spawnSync(process.execPath, ['--require', preload, 'apps/console/index.cjs'], {
      cwd: project, encoding: 'utf8', timeout: 10_000,
      env: { PATH: process.env.PATH, OPENSSL_CONF: '/dev/null', AGENT_DEPLOY_ROOT: root,
        AGENT_DEPLOY_PROFILE: profile, AGENT_DEPLOY_SELECTION_FILE: path.join(root, 'selection.json') },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /控制台监听/u);
    if (tell) {
      assert.match(result.stderr, /尚未设置 deployProfile\.console\.publicOrigin.*重启控制台/u);
      assert.match(result.stderr, /full HTTP\(S\) origin.*restart the console/u);
    } else assert.equal(result.stderr, '');
  }
});

for (const [scenario, code, zh, en] of startupFailures) {
  test(`原生控制台启动诊断：${scenario}`, t => {
    const { project } = require('../../helpers/console-server-fixture.cjs');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'console-start-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const profile = path.join(root, 'profile.cjs');
    const marker = 'synthetic-private-start-detail';
    fs.writeFileSync(profile, `const example = require(${JSON.stringify(path.join(project, 'deploy/profiles/example/index.cjs'))});
      const console = ${code ? '{}' : `{ engine: { adapter: ${JSON.stringify(marker)} } }`};
      module.exports = { deployProfile: { ...example.deployProfile, console } };`);

    const args = [];
    if (code) {
      // 模拟 Node 的监听错误事件，让真实入口走失败分支，无需开放本机端口。
      const preload = path.join(root, 'listen-error.cjs');
      fs.writeFileSync(preload, `require('node:net').Server.prototype.listen = function () {
        const error = Object.assign(new Error(${JSON.stringify(marker)}), { code: ${JSON.stringify(code)} });
        process.nextTick(() => this.emit('error', error));
        return this;
      };`);
      args.push('--require', preload);
    }

    const result = spawnSync(process.execPath, [...args, 'apps/console/index.cjs'], {
      cwd: project, encoding: 'utf8', timeout: 10_000,
      env: { PATH: process.env.PATH, OPENSSL_CONF: '/dev/null', AGENT_DEPLOY_ROOT: root,
        AGENT_DEPLOY_PROFILE: profile, AGENT_DEPLOY_SELECTION_FILE: path.join(root, 'selection.json') },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stderr, `${zh}\n${en}\n`);
    assert.ok(!result.stdout.includes(marker));
    assert.equal(fs.existsSync(path.join(root, 'console', 'instance.lock')), false);
  });
}

test('原生控制台启动成功按顺序报告实际监听地址的中英文', t => {
  const { project } = require('../../helpers/console-server-fixture.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'console-listening-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile.cjs');
  const preload = path.join(root, 'listener.cjs');
  // 模拟监听成功和随机端口的回报，让真实入口打印提示并释放锁。
  fs.writeFileSync(preload, `require('node:net').Server.prototype.listen = function (port, host, ready) {
    require('node:assert/strict').equal(port, 0);
    this.address = () => ({ address: host, port: 49152 });
    process.nextTick(() => { ready(); this.emit('close'); });
    return this;
  };`);
  for (const [host, remote, zhEnding, enEnding] of [
    ['127.0.0.1', false, '。', '.'],
    ['::', true, '，档案已显式启用其他监听地址。', '. The profile explicitly enables a non-default listen address.'],
  ]) {
    fs.writeFileSync(profile, `const example = require(${JSON.stringify(path.join(project, 'deploy/profiles/example/index.cjs'))});
      module.exports = { deployProfile: { ...example.deployProfile,
        console: { host: ${JSON.stringify(host)}, port: 0, allowRemote: ${remote} } } };`);
    const result = spawnSync(process.execPath, ['--require', preload, 'apps/console/index.cjs'], {
      cwd: project, encoding: 'utf8', timeout: 10_000,
      env: { PATH: process.env.PATH, OPENSSL_CONF: '/dev/null', AGENT_DEPLOY_ROOT: root,
        AGENT_DEPLOY_PROFILE: profile, AGENT_DEPLOY_SELECTION_FILE: path.join(root, 'selection.json') },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.endsWith(`控制台监听 HTTP ${host} 端口 49152${zhEnding}\n`
      + `The console is listening on HTTP ${host} port 49152${enEnding}\n`), result.stdout);
    assert.equal(fs.existsSync(path.join(root, 'console', 'instance.lock')), false);
  }
});

test('内存线路库保留内置站名，配置后的内置站只读', async () => {
  const { firstKey } = require('../../helpers/console-server-fixture.cjs');
  const library = createStationLibrary({ env: { OPENROUTER_API_KEY: 'fake-CONSOLE-builtin-key' } });
  const builtin = library.list().stations.find(station => station.id === 'openrouter');
  assert.equal(builtin.source, 'builtin');
  assert.equal(builtin.keyHint, '…-key');
  await assert.rejects(library.update('openrouter', { label: 'example' }), { code: 'forbidden' });
  assert.throws(() => library.remove('openrouter', { usedBy: [] }), { code: 'forbidden' });
  const { station } = await library.add({ label: 'OpenRouter', baseUrl: 'https://station.example.invalid', apiKey: firstKey });
  assert.equal(station.id, 'openrouter-2');
  assert.equal(station.status, 'failed');
});

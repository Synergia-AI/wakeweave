// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { Duplex, duplexPair } = require('node:stream');
const { test } = require('node:test');
const { createAgentEngineClient } = require('../../../../core/session/agent-engine-client.js');
const { createAgyPort } = require('../../../../services/console/server/agy-port.cjs');
const { createAgyRpc } = require('../../../../services/console/server/agy-rpc.cjs');
const { createEnrollmentSessions } = require('../../../../providers/agy/accounts/agy-enrollment-session.js');

const fixture = path.join(__dirname, '../../../../contracts/interop/agy-admin-rpc/frames.ndjson');
const [spec, ...rows] = fs.readFileSync(fixture, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
assert.equal(spec.version, 1);
const operations = new Map(rows.filter(row => row.kind === 'operation').map(row => [row.id, row]));
const streams = rows.filter(row => row.kind === 'stream');
const beginning = operations.get('begin-ok');
const busy = operations.get('begin-busy');
const terminal = beginning.request.context;
const socketPath = '/synthetic/engine';
const turn = () => new Promise(resolve => setImmediate(resolve));
const jsonl = frame => JSON.stringify(frame) + '\n';
const bind = (frame, requestId) => ({ ...frame, requestId });

function duplex(onWrite) {
  return new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      onWrite(chunk);
      done();
    },
  });
}

function stubConnections(onRequest) {
  const sockets = [];
  const requests = [];
  function connect(name) {
    assert.equal(name, socketPath);
    const socket = duplex(chunk => {
      const line = chunk.toString('utf8');
      assert.equal(line.indexOf('\n'), line.length - 1);
      const request = JSON.parse(line);
      requests.push(request);
      onRequest(socket, request);
    });
    sockets.push(socket);
    queueMicrotask(() => {
      socket.push('{"type":"status","recoverAskVersion":1}\n');
      socket.emit('connect');
    });
    return socket;
  }
  return { connect, sockets, requests };
}

function assertRequest(request, template, client) {
  const { requestId, context, ...fields } = request;
  const { requestId: _, context: expectedContext, ...expectedFields } = template;
  assert.equal(typeof requestId, 'string');
  if (client === 'console') {
    if (template.op === beginning.request.op) delete expectedFields.payload;
    assert.deepEqual(context, expectedContext);
  } else {
    for (const [key, value] of Object.entries(expectedContext)) assert.equal(context[key], value);
    assert.equal(context.hubContext, context.chatId ? 'group:telegram:-8' : 'dm');
  }
  assert.deepEqual(fields, expectedFields);
}

function invoke(target, request, client) {
  const payload = request.payload || {};
  const args = client === 'bridge' ? [request.context] : [];
  switch (request.op) {
    case 'begin_agy_enrollment':
      return target[client === 'bridge' ? 'beginAgyEnrollment' : 'begin'](...args);
    case 'read_agy_enrollment':
      return target[client === 'bridge' ? 'readAgyEnrollment' : 'read'](payload.enrollmentId, ...args);
    case 'submit_agy_enrollment_code':
      return target[client === 'bridge' ? 'submitAgyEnrollmentCode' : 'submit'](payload.enrollmentId, payload.code, ...args);
    case 'cancel_agy_enrollment':
      return target[client === 'bridge' ? 'cancelAgyEnrollment' : 'cancel'](payload.enrollmentId, ...args);
    case 'set_agy_account':
      return target[client === 'bridge' ? 'setAgyAccount' : 'setActive'](payload.accountId, ...args);
    case 'refresh_agy_usage':
      return target[client === 'bridge' ? 'refreshAgyUsage' : 'refreshUsage'](...args);
    default:
      throw new Error(`未知样本操作 ${request.op}`);
  }
}

function assertBridgeReply(promise, row) {
  const { type, requestId, ok, ...result } = row.response;
  if (row.request.op === 'refresh_agy_usage' && ok) {
    return promise.then(reply => assert.deepEqual(reply, { ok: result.usageOk, error: result.usageError }));
  }
  if (row.request.op === 'set_agy_account' && ok) return promise.then(reply => assert.deepEqual(reply, result));
  if (row.request.op === 'set_agy_account' || row.request.op === 'refresh_agy_usage') {
    return assert.rejects(promise, { message: result.error, engineResponseKnown: true });
  }
  return promise.then(reply => assert.deepEqual(reply, { ok, ...result }));
}

test('控制台使用逐请求连接，投影四个登记动作、手动换号和额度', async () => {
  const applicable = [...operations.values()].filter(row => row.console);
  let index = 0;
  const wire = stubConnections((socket, request) => {
    const row = applicable[index++];
    assertRequest(request, row.request, 'console');
    socket.push(jsonl(bind(row.response, request.requestId)));
  });
  const port = createAgyPort(createAgyRpc({ socketPath, connect: wire.connect }));
  for (const row of applicable) {
    const pending = invoke(port, row.request, 'console');
    if (row.console.status) {
      await assert.rejects(pending, error => {
        assert.equal(error.status, row.console.status, row.id);
        assert.equal(error.body.error.code, row.console.code, row.id);
        for (const detail of [row.response.message, row.response.usageError]) {
          if (detail) assert.ok(!JSON.stringify(error.body).includes(detail), row.id);
        }
        return true;
      });
    } else assert.deepEqual(await pending, row.console.value, row.id);
    assert.equal(wire.sockets.at(-1).destroyed, true, row.id);
  }
  assert.equal(wire.sockets.length, applicable.length);
  assert.equal(new Set(wire.requests.map(request => request.requestId)).size, applicable.length);
});

test('桥复用一条连接，保留管理应答、错误和 ACL 请求语境', async t => {
  const applicable = [...operations.values()];
  let index = 0;
  const wire = stubConnections((socket, request) => {
    const row = applicable[index++];
    assertRequest(request, row.request, 'bridge');
    socket.push(jsonl(bind(row.response, request.requestId)));
  });
  t.mock.method(net, 'createConnection', wire.connect);
  const client = createAgentEngineClient({ socketPath, source: 'terminal' });
  t.after(() => client.close());
  for (const row of applicable) await assertBridgeReply(invoke(client, row.request, 'bridge'), row);
  assert.equal(wire.sockets.length, 1);
  assert.equal(wire.sockets[0].destroyed, false);
  assert.equal(new Set(wire.requests.map(request => request.requestId)).size, applicable.length);
});

function sendScenario(socket, request, row) {
  if (row.end === 'close') return socket.destroy();
  if (row.end === 'silence') return;
  const prefix = (row.prefix || []).map(frame => jsonl(
    frame.requestId === beginning.request.requestId ? bind(frame, request.requestId) : frame,
  )).join('');
  const response = JSON.stringify(bind(busy.response, request.requestId));
  const padding = row.bytes === undefined ? 0 : row.bytes - Buffer.byteLength(response);
  const tail = '\n' + (row.thenNext ? jsonl(bind(beginning.response, request.requestId)) : '');
  const frame = Buffer.from(response + ' '.repeat(padding) + tail);
  if (row.bytes) assert.equal(frame.indexOf(10), row.bytes);
  const split = row.splitUtf8 ? frame.indexOf(Buffer.from(row.splitUtf8)) + 1
    : row.bytes ? row.bytes - 1 : frame.length;
  if (row.splitUtf8) assert.ok(split > 0);
  socket.push(Buffer.concat([Buffer.from(prefix), frame.subarray(0, split)]));
  if (split < frame.length) setImmediate(() => socket.push(frame.subarray(split)));
}

for (const row of streams) {
  test(`管理帧到达方式 ${row.id}`, { timeout: 5000 }, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const consoleWire = stubConnections((socket, request) => sendScenario(socket, request, row));
    const rpc = createAgyRpc({ socketPath, connect: consoleWire.connect });
    const short = rpc(beginning.request.op);
    if (row.end === 'silence') {
      await turn();
      let settled = false;
      short.then(() => { settled = true; });
      t.mock.timers.tick(spec.waitMs.console.default - 1);
      await turn();
      assert.equal(settled, false);
      t.mock.timers.tick(1);
    }
    const shortResult = await short;
    const requestId = consoleWire.requests[0].requestId;
    assert.deepEqual(shortResult, row.expect.console === 'null' ? null
      : bind(row.expect.console === 'next' ? beginning.response : busy.response, requestId));
    assert.equal(consoleWire.sockets[0].destroyed, true);

    const longWire = stubConnections((socket, request) => {
      if (longWire.requests.length === 1) sendScenario(socket, request, row);
      else socket.push(jsonl(bind(beginning.response, request.requestId)));
    });
    const events = [];
    t.mock.method(net, 'createConnection', longWire.connect);
    const client = createAgentEngineClient({ socketPath, source: 'terminal', onEvent: frame => events.push(frame) });
    t.after(() => client.close());
    const long = invoke(client, beginning.request, 'bridge');
    if (row.expect.bridge === 'disconnect') {
      await assert.rejects(long, { message: 'daemon 连接已断开' });
      t.mock.timers.tick(spec.waitMs.bridge.reconnect);
      await client.ready;
      assert.equal(longWire.sockets.length, 2);
      assert.equal(longWire.requests.length, 1);
      await assertBridgeReply(invoke(client, beginning.request, 'bridge'), beginning);
    } else if (row.expect.bridge === 'pending') {
      let settled = false;
      long.finally(() => { settled = true; }).catch(() => {});
      await turn();
      t.mock.timers.tick(spec.waitMs.console.set_agy_account);
      await turn();
      assert.equal(settled, false);
      longWire.sockets[0].push(jsonl(bind(beginning.response, longWire.requests[0].requestId)));
      await assertBridgeReply(long, beginning);
    } else {
      await assertBridgeReply(long, busy);
      assert.deepEqual(events, (row.prefix || []).filter(frame => frame.type === 'event')
        .map(frame => bind(frame, longWire.requests[0].requestId)));
    }
  });
}

test('控制台额度和换号保留从建连开始计时的各自预算', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const op of ['refresh_agy_usage', 'set_agy_account']) {
    const connect = () => duplex(() => assert.fail('超时用例未接通'));
    const rpc = createAgyRpc({ socketPath, connect });
    const reply = rpc(op);
    let settled = false;
    reply.then(() => { settled = true; });
    t.mock.timers.tick(spec.waitMs.console[op] - 1);
    await turn();
    assert.equal(settled, false);
    t.mock.timers.tick(1);
    assert.equal(await reply, null);
  }
});

test('桥仍要求 daemon 在首次连接期限内完成 status 握手', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const endpoint = duplex(() => assert.fail('握手完成前不发送请求'));
  t.mock.method(net, 'createConnection', () => endpoint);
  const client = createAgentEngineClient({ socketPath });
  t.after(() => client.close());
  const ready = client.ready;
  t.mock.timers.tick(spec.waitMs.bridge.connect - 1);
  assert.equal(endpoint.destroyed, false);
  t.mock.timers.tick(1);
  await assert.rejects(ready, { message: `连接 ${socketPath} 超时（${spec.waitMs.bridge.connect}ms 内未完成 status 握手）` });
  assert.equal(endpoint.destroyed, true);
});

test('同一份样本通过真实 daemon 的分帧、管理 ACL、分派和登记状态机', { timeout: 5000 }, async t => {
  process.env.AGENT_PERSONA_PACK ??= 'example';
  process.env.AGENT_DEPLOY_PROFILE ??= 'example';
  const { createAgentEngineDaemon } = require('../../../../apps/engine/agent-engine.js');
  const scratch = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'agy-admin-rpc-'));
  t.after(() => scratch.remove());

  let accept;
  t.mock.method(net, 'createServer', listener => {
    accept = listener;
    const server = new EventEmitter();
    server.listen = () => queueMicrotask(() => server.emit('listening'));
    server.close = () => {};
    return server;
  });
  const helperWrites = [];
  const helper = duplex(chunk => helperWrites.push(JSON.parse(chunk)));
  const sessions = createEnrollmentSessions({
    pool: { ids: () => ['acct1'] },
    connect: () => helper,
    now: () => Date.parse(beginning.response.enrollment.startedAt),
  });
  let reads = 0;
  const switchCalls = [];
  const daemon = createAgentEngineDaemon({
    socketPath: path.join(scratch.path, 'socket'), eventLogPath: path.join(scratch.path, 'events'),
    engine: { isTripped: () => false, close: () => sessions.close(), agyEnrollment: sessions,
      async setAgyAccount(id) {
        switchCalls.push(id);
        if (id !== 'acct2') throw new Error('换号没成：这个号不在池里');
        return { active: id, previous: 'acct1', unchanged: false };
      },
      async refreshAgyUsage() { return ++reads === 1 ? { ok: true } : { ok: false, error: '合成读数失败' }; },
    },
  });
  const [client, peer] = duplexPair();
  const reader = readline.createInterface({ input: client });
  try {
    await daemon.ready;
    const greeting = once(reader, 'line');
    accept(peer);
    assert.equal(JSON.parse((await greeting)[0]).type, 'status');

    // 真状态机分配随机登记 ID。只绑定这个动态值，所有返回字段仍来自固定样本。
    const fixtureId = beginning.response.enrollment.enrollmentId;
    let actualId;
    for (const row of operations.values()) {
      if (row.id === 'submit-ok') {
        helper.emit('connect');
        helper.push(['pick-id', 'login-dir', 'login-url']
          .map(stage => jsonl({ event: 'stage', stage, accountId: 'acct2' })).join(''));
        helper.push(jsonl({ event: 'login-url', url: 'https://accounts.google.com/example' }));
        await turn();
      }
      const request = bind(structuredClone(row.request), row.id);
      if (request.payload?.enrollmentId === fixtureId) request.payload.enrollmentId = actualId;
      const bytes = Buffer.from(jsonl(request));
      const marker = bytes.indexOf(Buffer.from('合'));
      const split = marker >= 0 ? marker + 1 : Math.floor(bytes.length / 2);
      const waiting = once(reader, 'line');
      client.write(bytes.subarray(0, split));
      await turn();
      client.write(bytes.subarray(split));
      const [line] = await waiting;
      const response = JSON.parse(line);
      const expected = bind(structuredClone(row.response), row.id);
      if (row === beginning) {
        assert.ok(response.enrollment, '开始登记须返回 enrollment 字段');
        actualId = response.enrollment.enrollmentId;
        assert.match(actualId, /^e-[0-9a-f]{16}$/u);
      }
      if (expected.enrollment) expected.enrollment.enrollmentId = actualId;
      assert.deepEqual(response, expected, row.id);
    }
    assert.deepEqual(helperWrites, [
      { v: 1, op: 'begin', poolIds: ['acct1'] },
      { op: 'code', code: operations.get('submit-ok').request.payload.code },
      { op: 'cancel' },
    ]);
    assert.deepEqual(switchCalls, ['acct2', 'acct3']);
    assert.equal(reads, 2);
  } finally {
    reader.close();
    client.destroy();
    daemon.close();
    helper.destroy();
  }
});

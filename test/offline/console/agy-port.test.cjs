// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { Duplex } = require('node:stream');
const { test } = require('node:test');
const { createEngineRpc } = require('../../../apps/engine/agent-engine-rpc.js');
const { createAgyPort } = require('../../../services/console/server/agy-port.cjs');
const { createAgyRpc } = require('../../../services/console/server/agy-rpc.cjs');

const id = 'e-f0123456789abcde';
const at = 1_890_000_000_000;
const expiresAt = new Date(at).toISOString();
const socketPath = '/synthetic/runtime/.agent-engine.sock';
const unavailable = { state: 'unavailable' };
const view = (state, extra) => ({ ok: true, enrollment: { enrollmentId: id, state, expiresAt, ...extra } });

function wire(onRequest, sockets) {
  return name => {
    assert.equal(name, socketPath);
    const socket = new Duplex({
      read() {},
      write(chunk, _encoding, callback) {
        const line = chunk.toString();
        assert.equal(line.at(-1), '\n');
        onRequest(socket, JSON.parse(line));
        callback();
      },
    });
    sockets.push(socket);
    queueMicrotask(() => {
      socket.push('{"type":"status"}\n');
      socket.emit('connect');
    });
    return socket;
  };
}

test('Unix RPC 与真实引擎管理分派对接，匹配请求号并正确投影各字段', async () => {
  const sockets = [];
  const requests = [];
  const engine = {
    describeModels: () => ({ discard: 'irrelevant', agyMain: { accounts: { enabled: true, active: 'acct1',
      pool: [{ id: 'acct1', label: 'Demo 账户', state: 'needs-login', usage: {
        at, error: 'private diagnostic', groups: [{ name: 'Gemini', buckets: [
          { id: 'bucket1', window: '5h', remaining: 0, resetAt: at + 10_000 },
          { id: 'bucket2', window: 'weekly', remaining: null, resetAt: null },
        ] }],
      } }, { id: 'acct2', usage: { at: null, error: 'private diagnostic', groups: [] } }],
    } } }),
    agyEnrollment: {
      begin: () => view('starting'),
      read: enrollmentId => {
        assert.equal(enrollmentId, id);
        return view('awaiting-code', { loginUrl: 'https://accounts.google.com/example' });
      },
      submit: (enrollmentId, code) => {
        assert.equal(enrollmentId, id);
        assert.equal(code, 'demo-authorization');
        return view('verifying');
      },
      cancel: enrollmentId => {
        assert.equal(enrollmentId, id);
        return view('cancelled');
      },
    },
    setAgyAccount: async accountId => ({ active: accountId, previous: 'acct1', unchanged: false }),
    refreshAgyUsage: async () => ({ ok: true }),
  };
  const engineRpc = createEngineRpc({ getEngine: () => engine, managementOwners: new Set(), handleAsk: assert.fail,
    respond(socket, requestId, ok, fields) {
      socket.push(JSON.stringify({ type: 'response', requestId: 'another-request', ok: true }) + '\n');
      socket.push(Buffer.alloc(1024 * 1024 + 1, 120));
      socket.push('\n');
      const bytes = Buffer.from(JSON.stringify({ type: 'response', requestId, ok, ...fields }) + '\n');
      const split = bytes.indexOf(Buffer.from('账')) + 1;
      socket.push(bytes.subarray(0, split));
      socket.push(bytes.subarray(split));
    } });
  const port = createAgyPort(createAgyRpc({ socketPath, connect: wire((socket, message) => {
    assert.equal(message.type, 'request');
    assert.equal(message.source, 'terminal');
    assert.deepEqual(message.context, { source: 'terminal', trustZone: 'terminal' });
    requests.push(message);
    engineRpc(socket, message);
  }, sockets) }));

  assert.deepEqual(await port.get(), { available: true, accounts: [
    { id: 'acct1', label: 'Demo 账户', active: true, usageAt: expiresAt, usage: { groups: [{
      name: 'Gemini', buckets: [{ window: '5h', remaining: 0, resetAt: new Date(at + 10_000).toISOString() },
        { window: 'weekly', remaining: null, resetAt: null }],
    }] } },
    { id: 'acct2', label: 'acct2', active: false, usageAt: null, usage: null },
  ], enrollment: null });
  assert.deepEqual(await port.begin(), { id, state: 'starting', expiresAt, loginUrl: null, error: null });
  assert.equal((await port.get()).enrollment.loginUrl, 'https://accounts.google.com/example');
  assert.equal((await port.submit(id, 'demo-authorization')).state, 'verifying');
  assert.equal((await port.cancel(id)).state, 'cancelled');
  assert.deepEqual(await port.setActive('acct2'), { active: 'acct2', unchanged: false });
  assert.deepEqual(await port.refreshUsage(), { ok: true });
  assert.deepEqual(requests.map(request => request.op), ['describe_models', 'begin_agy_enrollment', 'describe_models',
    'read_agy_enrollment', 'submit_agy_enrollment_code', 'cancel_agy_enrollment', 'set_agy_account', 'refresh_agy_usage']);
  assert.equal(new Set(requests.map(request => request.requestId)).size, requests.length);
  assert.equal(sockets.every(socket => socket.destroyed), true);
});

test('RPC 超时、连接错误和提前断开统一返回不可用', async () => {
  for (const close of [() => {}, socket => socket.destroy(new Error('fixture')), socket => socket.push(null)]) {
    const sockets = [];
    const rpc = createAgyRpc({ socketPath, connect: wire(close, sockets), timeoutMs: 20 });
    assert.equal(await rpc('describe_models'), null);
    assert.equal(sockets[0].destroyed, true);
  }
});

test('空池能加首号，冲突可回读，登记消失后清除 ID', async () => {
  let reply = { ...view('awaiting-code'), ok: false, error: 'busy' };
  const calls = [];
  const port = createAgyPort(op => {
    calls.push(op);
    return op === 'describe_models' ? { ok: true, agyMain: { owner: 'api' } } : reply;
  });
  assert.deepEqual(await port.get(), { available: true, accounts: [], enrollment: null });
  await assert.rejects(port.begin(), { status: 409 });
  reply = view('awaiting-code', { loginUrl: 'https://accounts.google.com.example.invalid/' });
  assert.deepEqual(await port.get(), { available: true, accounts: [],
    enrollment: { id, state: 'awaiting-code', expiresAt, loginUrl: null, error: null } });
  reply = { ok: false, error: 'not-found' };
  assert.deepEqual(await port.get(), { available: true, accounts: [], enrollment: null });
  await port.get();
  assert.deepEqual(calls, ['describe_models', 'begin_agy_enrollment', 'describe_models', 'read_agy_enrollment',
    'describe_models', 'read_agy_enrollment', 'describe_models']);
});

test('AGY 端口映射已知错误，额度失败丢弃上游文字', async () => {
  let reply;
  const port = createAgyPort(() => reply);
  for (const [error, status] of Object.entries({ 'wrong-state': 409, 'not-found': 404, 'bad-code': 422,
    'pool-write-failed': 422, forbidden: 403, internal: 500, unknown: 500 })) {
    reply = { ok: false, error, message: 'private diagnostic' };
    await assert.rejects(port.read(id), failure => failure.status === status
      && !JSON.stringify(failure.body).includes(reply.message));
  }
  for (const [error, status] of Object.entries({
    'accountId 不合格': 422, '换号没成：这个号不在池里': 404, '换号没成：正在换号，稍后再点': 409,
    '会话管理请求未通过 owner ACL': 403, 'unknown failure': 422,
  })) {
    reply = { ok: false, error };
    await assert.rejects(port.setActive('acct2'), { status });
  }
  reply = { ok: true, usageOk: false, usageError: 'private diagnostic' };
  await assert.rejects(port.refreshUsage(), failure => failure.status === 422
    && !JSON.stringify(failure.body).includes(reply.usageError));
  reply = { ok: false, error: 'unavailable' };
  assert.deepEqual(await port.refreshUsage(), unavailable);
  reply = { ok: false, code: 'ENGINE_MAINTENANCE' };
  assert.deepEqual(await port.begin(), unavailable);
  reply = view('unknown');
  assert.deepEqual(await port.read(id), unavailable);
});

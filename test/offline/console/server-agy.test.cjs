// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { createAgyPort } = require('../../../services/console/server/agy-port.cjs');
const { createFakeAgyPort } = require('../../../apps/scripts/console/fake-agy.cjs');
const { createConsoleClient } = require('../../helpers/console-http.cjs');
const { fixture, api, authenticate, bytes, json, password } = require('../../helpers/console-server-fixture.cjs');

test('AGY 路由需要管理员与写请求 CSRF，登记完成后向导可继续', async t => {
  const f = fixture(t);
  const server = f.server({ agy: createFakeAgyPort({ now: f.now }) });
  const client = await createConsoleClient(t, server);
  await api(client, 'GET', '/agy', undefined, 401);
  await api(client, 'GET', '/session');
  await api(client, 'POST', '/agy/enrollments', {}, 401);
  await authenticate(client, bytes(f.codeFile).trim());
  const initial = await api(client, 'GET', '/agy');
  assert.equal(initial.available, true);
  assert.equal(initial.enrollment, null);
  assert.deepEqual(initial.accounts.map(account => account.active), [true, false]);
  assert.equal((await client.send('POST', '/agy/enrollments', { omitCsrf: true })).status, 403);
  const enrollment = await api(client, 'POST', '/agy/enrollments');
  const route = `/agy/enrollments/${enrollment.id}`;
  assert.equal(enrollment.state, 'starting');
  await api(client, 'POST', '/agy/enrollments', {}, 409);
  await api(client, 'POST', '/setup/agy', { enrollmentId: enrollment.id }, 409);
  assert.equal((await api(client, 'GET', '/setup/state')).steps[4].status, 'todo');
  f.advance(2000);
  const waiting = await api(client, 'GET', route);
  assert.equal(waiting.state, 'awaiting-code');
  assert.match(waiting.loginUrl, /^https:\/\/accounts\.google\.com\//u);
  const code = 'synthetic-one-time-approval-407';
  assert.equal((await client.send('POST', `${route}/code`, { omitCsrf: true, body: { code } })).status, 403);
  assert.equal((await api(client, 'POST', `${route}/code`, { code }, 200)).state, 'verifying');
  await api(client, 'POST', `${route}/code`, { code }, 409);
  f.advance(2000);
  assert.equal((await api(client, 'GET', route)).state, 'done');
  assert.equal((await api(client, 'GET', '/agy')).accounts.length, 3);
  assert.equal((await client.send('POST', '/setup/agy', { omitCsrf: true, body: { enrollmentId: enrollment.id } })).status, 403);
  assert.equal((await api(client, 'POST', '/setup/agy', { enrollmentId: enrollment.id })).steps[4].status, 'done');
  assert.equal((await api(client, 'POST', '/setup/agy', { skip: true })).steps[4].status, 'done');
  assert.equal(json(path.join(f.root, 'console', 'wizard.json')).agy, 'done');
  assert.deepEqual(await api(client, 'PUT', '/agy/active', { accountId: 'acct2' }), { active: 'acct2', unchanged: false });
  assert.deepEqual(await api(client, 'POST', '/agy/usage/refresh'), { ok: true });
  assert.equal((await api(client, 'GET', '/agy')).accounts[1].usage.groups[0].buckets[0].remaining, 0.75);
  const next = await api(client, 'POST', '/agy/enrollments');
  assert.equal((await api(client, 'DELETE', `/agy/enrollments/${next.id}`)).state, 'cancelled');
  const output = JSON.stringify([client.output, f.log, f.logError]);
  assert.equal(Number(output.includes(code)), 0);
  for (const file of fs.readdirSync(path.join(f.root, 'console'))) {
    assert.equal(bytes(path.join(f.root, 'console', file)).includes(code), false);
  }
});

test('无引擎时返回不可用，旧向导仍视为跳过，恶意诊断与异常零回显', async t => {
  const f = fixture(t);
  const client = await createConsoleClient(t, f.server());
  await authenticate(client, bytes(f.codeFile).trim());
  assert.deepEqual(await api(client, 'GET', '/agy'),
    { available: false, accounts: [], enrollment: null, reason: 'engine-unavailable' });
  assert.deepEqual(await api(client, 'POST', '/agy/enrollments'), { state: 'unavailable' });
  fs.writeFileSync(path.join(f.root, 'console', 'wizard.json'), '{"finish":{"restarted":true}}\n');

  const id = 'e-0000000000000001';
  const route = `/agy/enrollments/${id}/code`;
  const echo = 'synthetic-code-that-upstream-echoes-993';
  let attempt = 0;
  const agy = createAgyPort((op, payload) => {
    assert.equal(op, 'submit_agy_enrollment_code');
    assert.equal(payload.code, echo);
    attempt += 1;
    if (attempt === 1) return { ok: false, error: 'internal', message: echo };
    if (attempt === 2) return { ok: true, enrollment: { enrollmentId: id, state: 'failed', expiresAt: echo,
      loginUrl: `https://accounts.google.com/${echo}`, error: { reason: echo, message: echo, screenHint: [echo], fallback: echo } } };
    throw new Error(echo);
  });
  const injected = await createConsoleClient(t, f.server({ agy }));
  await api(injected, 'GET', '/session');
  await api(injected, 'POST', '/auth/login', { password });
  await api(injected, 'GET', '/session');
  assert.equal((await api(injected, 'GET', '/setup/state')).steps[4].status, 'skipped');
  for (const bad of ['', `left\u0000${echo}`, echo.repeat(120), [echo]]) {
    assert.equal((await api(injected, 'POST', route, { code: bad }, 422)).error.field, 'code');
  }
  assert.equal(attempt, 0);
  assert.equal((await api(injected, 'POST', route, { code: echo }, 500)).error.code, 'internal');
  assert.deepEqual(await api(injected, 'POST', route, { code: ` ${echo} ` }),
    { id, state: 'failed', loginUrl: null, expiresAt: null, error: { reason: 'internal' } });
  assert.deepEqual(await api(injected, 'POST', route, { code: echo }), { state: 'unavailable' });
  assert.equal(attempt, 3);
  assert.equal(f.logError.length, 1);
  const output = JSON.stringify([client.output, injected.output, f.log, f.logError]);
  assert.equal(Number(output.includes(echo)), 0);
});

test('管理拒绝经真实分派和控制台返回 403，外部正文不进响应', async t => {
  const { createEngineRpc } = require('../../../apps/engine/agent-engine-rpc.js');
  const denied = '会话管理请求未通过 owner ACL';
  const marker = '不可回显的合成正文';
  const guest = { trustZone: 'dm', senderId: '42' };
  const replies = [];
  let external = denied + marker;
  const rpc = createEngineRpc({
    managementOwners: new Set(),
    getEngine: () => ({ describeModels() { throw new Error(external); } }),
    respond(_socket, requestId, ok, data) { replies.push({ requestId, ok, ...data }); },
  });
  function invoke(op, context) {
    const requestId = String(replies.length);
    rpc(null, { op, context, requestId, payload: { text: marker } });
    const reply = replies.at(-1);
    assert.equal(reply.requestId, requestId);
    assert.equal(reply.ok, false);
    assert.ok(!JSON.stringify(reply).includes(marker));
    return reply;
  }
  const f = fixture(t);
  const agy = createAgyPort(op => invoke(op, guest));
  const client = await createConsoleClient(t, f.server({ agy }));
  await authenticate(client, bytes(f.codeFile).trim());
  for (const [method, route, body] of [
    ['GET', '/agy'], ['PUT', '/agy/active', { accountId: 'acct1' }], ['POST', '/agy/usage/refresh'],
  ]) {
    const reply = await api(client, method, route, body, 403);
    assert.equal(reply.error.code, 'forbidden');
  }
  assert.ok(!JSON.stringify([client.output, f.log, f.logError]).includes(marker));
  for (const op of ['maintain_memory', 'maintain_semantic_memory', 'queue_semantic_partial_review',
    'invalidate_memory', 'set_agy_account', 'refresh_agy_usage']) {
    assert.equal(invoke(op, guest).error, denied, op);
  }
  assert.equal(invoke('describe_models', { trustZone: 'terminal' }).error, '操作失败');
  external = denied;
  assert.equal(invoke('describe_models', { trustZone: 'terminal' }).error, '操作失败');
  for (const op of ['describe_models', 'set_agy_account', 'refresh_agy_usage']) {
    assert.equal(invoke(op, { ...guest, responseContract: marker }).error, '操作失败', op);
  }
});

test('换模型失败只转交本地清单拒绝码，外部错误码不得夹带正文', async () => {
  const { createEngineRpc } = require('../../../apps/engine/agent-engine-rpc.js');
  const marker = '不可回显的合成正文';
  for (const code of [marker, 'AGY_MODEL_NOT_ALLOWED']) {
    let reply;
    const rpc = createEngineRpc({
      managementOwners: new Set(),
      getEngine: () => ({ async setAgyModel() { throw Object.assign(new Error(marker), { code }); } }),
      respond(_socket, _id, ok, data) { reply = { ok, ...data }; },
    });
    await rpc(null, { op: 'set_agy_model', context: { trustZone: 'terminal' }, payload: { modelId: 'example' } });
    const expected = { ok: false, error: '操作失败' };
    if (code !== marker) expected.code = code;
    assert.deepEqual(reply, expected);
  }
});

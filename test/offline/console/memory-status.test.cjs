// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createConsoleServer } = require('../../../services/console/server/index.cjs');
const { createMemoryBackendStatus } = require('../../../services/console/server/memory-status.cjs');
const { createConsoleClient } = require('../../helpers/console-http.cjs');

async function api(client, method, route, body, status = 200) {
  const response = await client.send(method, route, { body });
  assert.equal(response.status, status, response.text);
  return response.body;
}

test('记忆状态仅管理员可读，探测只返回受控状态', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-status-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, 'config.json');
  let response = Response.json({ items: ['不返回上游正文'] });
  let instanceResponse = Response.json({});
  const calls = [];
  const memoryStatus = createMemoryBackendStatus({ root, fetchImpl: async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/api/status')) return instanceResponse;
    if (response instanceof Error) throw response;
    return response;
  } });
  const server = createConsoleServer({ root, webRoot: root, memoryStatus, log() {} });
  const client = await createConsoleClient(t, server);
  await api(client, 'GET', '/memory/status', undefined, 401);
  assert.equal(calls.length, 0);
  const code = fs.readFileSync(path.join(root, 'console/setup-code'), 'utf8').trim();
  await api(client, 'GET', '/session');
  await api(client, 'POST', '/setup/claim', { code });
  await api(client, 'GET', '/session');
  await api(client, 'POST', '/auth/password', { password: 'Sample passphrase for test' });
  await api(client, 'GET', '/session');
  fs.writeFileSync(config, '{"memoryHub":false}');
  assert.deepEqual(await api(client, 'GET', '/memory/status'), { backend: 'local', connection: null });
  assert.equal(calls.length, 0);
  fs.writeFileSync(config, '{"memoryHubBase":"http://hub.example.invalid"}');
  const unknown = { mode: null, writable: null };
  assert.deepEqual(await api(client, 'GET', '/memory/status'), { backend: 'hub', connection: 'connected', ...unknown });
  assert.match(calls[0].url, /^http:\/\/hub\.example\.invalid\/api\/search\?/u);
  assert.equal(calls[0].options.headers['X-Hub-Context'], 'dm');
  assert.equal(calls[0].options.redirect, 'error');
  assert.ok(calls[0].options.signal instanceof AbortSignal);
  assert.ok(response.bodyUsed);
  for (const instance of [{ mode: 'example', writable: false }, { mode: 'configured', writable: true },
    { mode: 'configured' }, { mode: 'unexpected', writable: true }, { mode: 'configured', writable: 'true' }]) {
    response = Response.json({ items: [] });
    instanceResponse = Response.json({ instance: { ...instance, unrelated: 'private instance data' } });
    const expected = ['example', 'configured'].includes(instance.mode) && typeof instance.writable === 'boolean' ? instance : unknown;
    assert.deepEqual(await api(client, 'GET', '/memory/status'), { backend: 'hub', connection: 'connected', ...expected });
  }
  response = Response.json({ items: [] });
  instanceResponse = new Response(null, { status: 404 });
  assert.deepEqual(await api(client, 'GET', '/memory/status'), { backend: 'hub', connection: 'connected', ...unknown });
  response = new Response(null, { status: 403 });
  assert.deepEqual(await api(client, 'GET', '/memory/status'), { backend: 'hub', connection: 'rejected', ...unknown });
  response = new Error('上游连接错误');
  assert.deepEqual(await api(client, 'GET', '/memory/status'), { backend: 'hub', connection: 'unavailable', ...unknown });
  fs.writeFileSync(config, '损坏的配置');
  assert.deepEqual(await api(client, 'GET', '/memory/status'), { backend: 'unknown', connection: 'invalid_config' });
  await api(client, 'POST', '/memory/status', {}, 404);
  assert.equal(calls.length, 16);
  assert(calls.every(({ url, options }) => /\/api\/(search\?|status$)/u.test(url) && options.method === undefined));
});

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { consoleAddress } = require('../../../services/console/server/index.cjs');
const { createConsoleClient } = require('../../helpers/console-http.cjs');
const { fixture, api, authenticate, bytes, password, loopback } = require('../../helpers/console-server-fixture.cjs');

test('静态根、安全头、越界路径、请求体损坏与上限', async t => {
  const f = fixture(t);
  const client = await createConsoleClient(t, f.server());
  const index = await client.send('GET', '/', { raw: true });
  assert.equal(index.text, '<main>test console</main>');
  assert.equal(index.headers['content-security-policy'], "default-src 'self'");
  assert.equal(index.headers['x-content-type-options'], 'nosniff');
  assert.equal(index.headers['referrer-policy'], 'no-referrer');
  assert.equal(index.headers['x-frame-options'], 'DENY');
  for (const rawPath of ['/../outside', '/%2e%2e/outside', '/%2e%2e%2foutside', '/..%5coutside', '/outside.txt']) {
    const result = await client.send('GET', rawPath, { raw: true });
    assert.equal(result.status, 404);
    assert.ok(!result.text.includes('outside web root'));
  }
  const stat = t.mock.method(require('node:fs/promises'), 'stat');
  assert.equal((await client.send('GET', '/parent', { raw: true })).status, 404);
  assert.equal(stat.mock.callCount(), 0, '越界目标在 stat 之前应被拒绝');
  stat.mock.restore();
  await authenticate(client, bytes(f.codeFile).trim());
  assert.equal((await client.send('PUT', '/preferences', { body: { locale: 'en' }, omitCsrf: true })).status, 403);
  for (const chunks of [['{oops'], ['[]'], [Buffer.from([0xff])], [' '.repeat(64 * 1024), '{}']]) {
    const result = await client.send('PUT', '/preferences', { chunks });
    assert.equal(result.status, 422);
    assert.equal(result.body.error.code, 'invalid');
  }
  const exact = '{"locale":"en"}'.padEnd(64 * 1024);
  assert.equal((await client.send('PUT', '/preferences', { chunks: [exact] })).status, 200);
  const large = await client.send('PUT', '/preferences', { chunks: [' '.repeat(65537)],
    headers: { 'content-length': '65537' } });
  assert.equal(large.status, 422);
  assert.equal((await api(client, 'POST', '/persona', { id: '../elsewhere', fromPack: 'example', names: {} }, 422)).error.field, 'id');
  assert.equal((await api(client, 'GET', '/agy/accounts', undefined, 404)).error.code, 'not_found');
  assert.equal((await api(client, 'POST', '/agy/accounts', {}, 404)).error.code, 'not_found');
});

test('监听需档案显式允许，HTTPS 会话 cookie 带 Secure', { skip: loopback }, async t => {
  assert.deepEqual(consoleAddress(), { host: '127.0.0.1', port: 8787, remote: false });
  assert.throws(() => consoleAddress({ host: '0.0.0.0' }), /allowRemote/u);
  assert.equal(consoleAddress({ host: '0.0.0.0', allowRemote: true }).remote, true);
  const f = fixture(t);
  const remote = await createConsoleClient(t, f.server());
  const response = await remote.send('GET', '/session', { encrypted: true });
  assert.match(response.headers['set-cookie'], /^console_session=.*; Path=\/; HttpOnly; SameSite=Strict; Secure$/u);
  const local = await createConsoleClient(t, f.server());
  assert.doesNotMatch((await local.send('GET', '/session')).headers['set-cookie'], /Secure/u);
});

test('只信任已配置的代理，登录按实际来源退避', { skip: loopback }, async t => {
  const f = fixture(t);
  const client = await createConsoleClient(t, f.server({ trustedProxies: ['192.0.2.10', '192.0.2.11'] }));
  const forwarded = (peer, chain, proto = 'https') => ({ address: peer,
    headers: { 'x-forwarded-for': chain, 'x-forwarded-proto': proto } });
  const trusted = forwarded('::ffff:192.0.2.10', '198.51.100.1, 192.0.2.11');
  assert.match((await client.send('GET', '/session', trusted)).headers['set-cookie'], /; Secure$/u);
  for (const [transport, expected] of [
    [trusted, 401],
    [forwarded('192.0.2.10', '203.0.113.99, 198.51.100.1, 192.0.2.11'), 429],
    [forwarded('192.0.2.10', '198.51.100.2'), 401],
    [forwarded('192.0.2.20', '198.51.100.3'), 401],
    [forwarded('192.0.2.20', '198.51.100.4'), 429],
  ]) {
    const result = await client.send('POST', '/auth/login', { ...transport, body: { password } });
    assert.equal(result.status, expected);
  }
  const other = await createConsoleClient(t, f.server({ trustedProxies: ['192.0.2.10'] }));
  const forged = await other.send('GET', '/session', forwarded('192.0.2.20', '198.51.100.3'));
  assert.doesNotMatch(forged.headers['set-cookie'], /Secure/u);
});

test('公开地址确定 Cookie 属性，写请求同时校验 Origin 和 CSRF', async t => {
  const f = fixture(t);
  const origin = 'https://console.example.invalid';
  const client = await createConsoleClient(t, f.server({ publicOrigin: origin }));
  assert.match((await client.send('GET', '/session')).headers['set-cookie'], /; Secure$/u);
  const body = { code: bytes(f.codeFile).trim() };
  for (const headers of [{}, { origin: 'null' }, { origin: 'https://other.example.invalid' },
    { origin, 'x-console-csrf': 'invalid' }]) {
    assert.equal((await client.send('POST', '/setup/claim', { body, headers })).body.error.code, 'csrf');
  }
  const claimed = await client.send('POST', '/setup/claim', { body, headers: { origin, host: 'console.example.invalid' } });
  assert.equal(claimed.status, 200);
  assert.match(claimed.headers['set-cookie'], /; Secure$/u);
  const newTab = await createConsoleClient(t, f.server({ publicOrigin: origin }));
  assert.equal((await newTab.send('GET', '/session', { headers: { cookie: client.getCookie() } })).body.sessionType, 'claim');
  const httpClient = await createConsoleClient(t, f.server({ publicOrigin: 'http://console.example.invalid' }));
  assert.doesNotMatch((await httpClient.send('GET', '/session', { encrypted: true })).headers['set-cookie'], /Secure/u);
  assert.throws(() => f.server({ trustedProxies: ['192.0.2.0/24'] }));
  assert.throws(() => f.server({ publicOrigin: origin + '/path' }));
});

test('回环控制台在路由前核对 Host，写入绑定端口、协议、会话与 CSRF', async t => {
  const f = fixture(t);
  const client = await createConsoleClient(t, f.server());
  for (const host of ['other.example.invalid', 'localhost:65536', 'localhost,127.0.0.1']) {
    assert.equal((await client.send('GET', '/', { raw: true, headers: { host } })).status, 403);
    const session = await client.send('GET', '/session', { headers: { host, 'x-forwarded-host': 'localhost' } });
    assert.equal(session.status, 403);
    assert.equal(session.headers['set-cookie'], undefined);
  }
  for (const host of ['localhost:18787', '127.0.0.1:8787', '[::1]:8787']) {
    assert.equal((await client.send('GET', '/session', { headers: { host } })).status, 200);
  }
  await authenticate(client, bytes(f.codeFile).trim());
  const body = { locale: 'en' };
  const host = 'localhost:18787';
  for (const origin of ['http://localhost:8787', 'https://localhost:18787', 'http://127.0.0.1:18787', 'null']) {
    assert.equal((await client.send('PUT', '/preferences', { body, headers: { host, origin } })).body.error.code, 'csrf');
  }
  assert.equal((await client.send('PUT', '/preferences', { body, headers: { host, origin: `http://${host}` } })).status, 200);
  assert.equal((await client.send('PUT', '/preferences', { body, headers: { host }, omitCsrf: true })).body.error.code, 'csrf');
  const anonymous = await createConsoleClient(t, f.server());
  assert.equal((await anonymous.send('PUT', '/preferences', { body, headers: { host } })).body.error.code, 'csrf');
  assert.equal((await client.send('PUT', '/preferences', { body, headers: { host } })).status, 200);
});

test('远程原生控制台会话入口依配置允许同一 LAN 来源，SSH 回环继续可用', async t => {
  const f = fixture(t);
  const host = '192.0.2.20:8787';
  const plain = await createConsoleClient(t, f.server());
  const configured = await createConsoleClient(t, f.server({ publicOrigin: 'http://' + host }));
  const response = (client, name) => client.send('GET', '/session', { headers: { host: name } });
  assert.deepEqual([
    (await response(plain, host)).status,
    (await response(configured, host)).status,
    (await response(plain, 'localhost:18787')).status,
  ], [403, 200, 200]);
});

test('原生升级入口实际登录并保存，配置远端时仅远端来源能写', async t => {
  for (const host of ['127.0.0.1:8787', '192.0.2.20:8787']) {
    await t.test(host, async t => {
      const f = fixture(t);
      const origin = 'http://' + host;
      const publicOrigin = host.startsWith('127.') ? undefined : origin;
      const client = await createConsoleClient(t, f.server({ publicOrigin }));
      const tunnel = { host: '127.0.0.1:8787', origin: 'http://127.0.0.1:8787' };
      const atOrigin = { host, origin };
      const send = (method, route, body) => client.send(method, route, { body, headers: atOrigin });
      const prove = async (method, route, body) => {
        const response = await send(method, route, body);
        assert.equal(response.status, 200, response.text);
        return response.body;
      };
      await prove('GET', '/session');
      await prove('POST', '/setup/claim', { code: bytes(f.codeFile).trim() });
      await prove('GET', '/session');
      await prove('POST', '/auth/password', { password });
      await prove('GET', '/session');
      await prove('POST', '/auth/logout');
      await prove('GET', '/session');
      if (publicOrigin) {
        assert.equal((await client.send('GET', '/session', { headers: tunnel })).status, 200);
        assert.equal((await client.send('POST', '/auth/login', { body: { password }, headers: tunnel })).body.error.code, 'csrf');
      }
      await prove('POST', '/auth/login', { password });
      assert.equal((await prove('GET', '/session')).authenticated, true);
      if (publicOrigin) {
        assert.equal((await client.send('PUT', '/preferences', { body: { locale: 'en' }, headers: tunnel })).body.error.code, 'csrf');
      }
      await prove('PUT', '/preferences', { locale: 'en' });
      assert.equal((await prove('GET', '/session')).locale, 'en');
    });
  }
});

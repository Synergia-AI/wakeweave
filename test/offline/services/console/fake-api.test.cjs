// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { Duplex } = require('node:stream');
const { test } = require('node:test');
const { createFakeApi } = require('../../../../apps/scripts/console/fake-api.cjs');

function request(server, method, path, headers, data) {
  // 用内存双工流交给同一个 HTTP 解析器与请求处理器，测试不打开监听端口。
  return new Promise((resolve, reject) => {
    const output = [];
    const socket = new Duplex({
      read() {},
      write(chunk, _encoding, callback) {
        output.push(chunk);
        callback();
      },
    });
    socket.setTimeout = () => socket;
    socket.destroySoon = () => socket.end();
    socket.once('error', reject);
    socket.once('finish', () => {
      const raw = Buffer.concat(output).toString('utf8');
      const boundary = raw.indexOf('\r\n\r\n');
      const [statusLine, ...headerLines] = raw.slice(0, boundary).split('\r\n');
      const headerPairs = headerLines.map(line => {
        const cut = line.indexOf(':');
        return [line.slice(0, cut).toLowerCase(), line.slice(cut + 1).trim()];
      });
      const responseHeaders = Object.fromEntries(headerPairs);
      const bodyText = raw.slice(boundary + 4);
      resolve({ raw, status: Number(statusLine.split(' ')[1]), headers: responseHeaders, bodyText });
      socket.destroy();
    });
    server.emit('connection', socket);
    socket.push(`${method} ${path} HTTP/1.0\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(data)}\r\n`
      + Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join('') + '\r\n' + data);
  });
}

function fixture(options) {
  const { server, claimCode } = createFakeApi(options);
  let cookie;
  let csrfToken;
  const responses = [];
  async function call(method, path, body, { expected = 200, csrf = csrfToken, raw } = {}) {
    const headers = {};
    if (csrf !== undefined) headers['X-Console-CSRF'] = csrf ?? '';
    if (cookie) headers.Cookie = cookie;
    const data = raw ?? (body === undefined ? '' : JSON.stringify(body));
    if (data) headers['Content-Type'] = 'application/json';
    const result = await request(server, method, path, headers, data);
    responses.push(result.raw);
    assert.equal(result.status, expected, `${method} ${path}`);
    if (result.headers['set-cookie']) cookie = result.headers['set-cookie'].split(';')[0];
    result.json = result.headers['content-type']?.includes('application/json') && result.bodyText
      ? JSON.parse(result.bodyText) : undefined;
    return result;
  }
  const api = (method, path, body, opts) => call(method, `/api/v1${path}`, body, opts);
  const session = async () => {
    const result = await api('GET', '/session');
    csrfToken = result.json.csrfToken;
    assert.deepEqual(Object.keys(result.json).sort(),
      ['authenticated', 'csrfToken', 'locale', 'passwordSet', 'sessionType', 'setupComplete']);
    return result;
  };
  return { call, api, session, claimCode, responses };
}

const password = 'local-demo-password-440';
const changedPassword = 'local-demo-password-441';
const token = 'demo-telegram-token-335';
const stationCredential = 'demo-station-key-229';
const replacement = 'demo-station-replacement-525';
const station = { label: 'Demo North', baseUrl: 'https://api.example.com/v1/', apiKey: stationCredential };

async function signUp(client) {
  const { api, claimCode, session } = client;
  const first = await session();
  assert.equal(first.json.authenticated, false);
  assert.equal(first.json.passwordSet, false);
  await api('POST', '/setup/claim', { code: claimCode }, { expected: 204 });
  await session();
  await api('POST', '/auth/password', { password }, { expected: 204 });
  assert.equal((await session()).json.authenticated, true);
}

function assertStation(result, status, method) {
  assert.deepEqual(Object.keys(result).sort(), ['station', 'verification']);
  assert.deepEqual(Object.keys(result.station).sort(),
    ['apiStyle', 'baseUrl', 'id', 'keyHint', 'label', 'models', 'source', 'status', 'verification']);
  assert.equal(result.station.status, status);
  assert.equal(result.verification.method, method);
  assert.deepEqual(Object.keys(result.verification).sort(), ['at', 'error', 'method', 'models', 'ok']);
}

test('假后端真实 HTTP 入口覆盖静态资源和全部控制台接口', async () => {
  const client = fixture();
  const { call, api, session, claimCode, responses } = client;
  const initial = await call('GET', '/');
  assert.match(initial.bodyText, /src="\.\/app\.js"/);
  assert.equal(initial.headers['content-security-policy'], "default-src 'self'");
  assert.equal(initial.headers['x-content-type-options'], 'nosniff');
  assert.equal(initial.headers['referrer-policy'], 'no-referrer');
  assert.equal(initial.headers['x-frame-options'], 'DENY');
  assert.match((await call('GET', '/app.js')).headers['content-type'], /^text\/javascript/);
  assert.match((await call('GET', '/console.css')).headers['content-type'], /^text\/css/);
  assert.equal((await call('GET', '/i18n/en.json')).json['app.title'], 'Bridge Console');
  await call('GET', '/missing.js', undefined, { expected: 404 });
  await call('GET', '/%2e%2e/fake-api.cjs', undefined, { expected: 404 });

  assert.equal((await api('GET', '/stations', undefined, { expected: 401 })).json.error.code, 'unauthenticated');
  assert.match((await session()).headers['set-cookie'], /^console_session=[\w-]+; HttpOnly; SameSite=Strict; Path=\/$/);
  assert.equal((await api('POST', '/setup/claim', { code: claimCode }, { csrf: '', expected: 403 })).json.error.code, 'csrf');
  assert.equal((await api('POST', '/setup/claim', undefined, { raw: `{${token}`, expected: 422 })).json.error.code, 'invalid');
  assert.equal((await api('POST', '/setup/claim', { code: token.repeat(4000) }, { expected: 422 })).json.error.code, 'invalid');
  await signUp(client);
  await api('POST', '/setup/claim', { code: claimCode }, { expected: 403 });
  const setup = (await api('GET', '/setup/state')).json;
  assert.equal(setup.current, 'telegram');
  assert.deepEqual(setup.steps.map(step => step.id), ['telegram', 'stations', 'chains', 'persona', 'agy', 'finish']);
  assert.deepEqual(setup.steps[4], { id: 'agy', status: 'todo' });
  await api('POST', '/setup/finish', {}, { expected: 422 });
  assert.deepEqual((await api('PUT', '/setup/telegram', { botToken: token, ownerId: '12345' })).json,
    { bot: { id: 123456, username: 'demo_bridge_bot' } });

  assert.deepEqual((await api('GET', '/stations')).json, { revision: 0, stations: [] });
  const added = (await api('POST', '/stations', station)).json;
  assertStation(added, 'ok', 'models');
  const id = added.station.id;
  assert.equal(added.station.keyHint, '…-229');
  assertStation((await api('PATCH', `/stations/${id}`, { apiKey: replacement })).json, 'ok', 'models');
  assertStation((await api('POST', `/stations/${id}/verify`, {})).json, 'ok', 'models');
  const spare = (await api('POST', '/stations', { ...station, label: 'Demo Spare' })).json.station;
  await api('DELETE', `/stations/${spare.id}`, undefined, { expected: 204 });
  assert.equal((await api('GET', '/stations')).json.stations.length, 1);
  const original = (await api('GET', '/chains')).json;
  const entry = { station: id, model: 'demo-small' };
  const { revision, ...emptyChains } = original;
  assert.deepEqual(emptyChains, { main: [], group: { primary: null, fallback: [], slowTimeoutMs: 20000 }, background: [] });
  const chains = { main: [entry], group: { primary: entry, fallback: [], slowTimeoutMs: 8000 }, background: [entry] };
  assert.deepEqual((await api('PUT', '/chains', { expectedRevision: revision, ...chains })).json, { revision: 1 });
  assert.deepEqual((await api('GET', '/chains')).json, { revision: 1, ...chains });
  assert.deepEqual((await api('DELETE', `/stations/${id}`, undefined, { expected: 409 })).json.error.details,
    { usedBy: ['main', 'group', 'background'] });

  const persona = (await api('GET', '/persona')).json;
  assert.equal(persona.active, 'example');
  assert.deepEqual(persona.packs, [{ id: 'example', source: 'example' }]);
  await api('POST', '/persona', { id: 'my-agent', fromPack: 'example', names: { agent: 'Demo Agent' } }, { expected: 204 });
  await api('PUT', '/persona/active', { id: 'my-agent' }, { expected: 204 });
  const active = (await api('GET', '/persona')).json;
  assert.equal(active.active, 'my-agent');
  assert.equal(active.names.agent, 'Demo Agent');
  assert.equal(active.names.owner, persona.names.owner);
  assert.equal((await api('GET', '/engine/status')).json.state, 'stopped');
  assert.equal((await api('GET', '/setup/state')).json.current, 'agy');
  assert.equal((await api('POST', '/setup/agy', { skip: true })).json.steps[4].status, 'skipped');
  assert.deepEqual((await api('POST', '/setup/finish')).json, { restarted: true });
  assert.equal((await session()).json.setupComplete, true);
  assert.deepEqual((await api('POST', '/engine/restart')).json, { restarted: true });
  const engine = (await api('GET', '/engine/status')).json;
  assert.equal(engine.state, 'running');
  assert.equal(engine.adapter, 'command');
  assert.ok(Number.isFinite(Date.parse(engine.since)));
  assert.deepEqual((await api('GET', '/agy')).json,
    { available: false, accounts: [], enrollment: null, reason: 'engine-unavailable' });
  assert.deepEqual((await api('POST', '/agy/enrollments')).json, { state: 'unavailable' });
  await api('PUT', '/preferences', { locale: 'zh-CN' }, { expected: 204 });
  assert.equal((await session()).json.locale, 'zh-CN');
  await api('POST', '/auth/password', { currentPassword: password, password: changedPassword }, { expected: 204 });
  await session();
  await api('POST', '/auth/logout', undefined, { expected: 204 });
  assert.equal((await session()).json.authenticated, false);
  await api('POST', '/auth/login', { password: changedPassword }, { expected: 204 });
  assert.equal((await session()).json.authenticated, true);
  const output = responses.join('\n');
  for (const secret of [password, changedPassword, token, claimCode, stationCredential, replacement]) {
    assert.ok(!output.includes(secret), 'HTTP 响应出现了凭据明文');
  }
});

test('假后端的 AGY 流程经 HTTP 从开始到完成，可取消及刷新额度', async () => {
  let time = 1_890_000_000_000;
  const client = fixture({ agyFlow: true, now: () => time });
  const { api, responses } = client;
  await signUp(client);
  const { json: start } = await api('POST', '/agy/enrollments');
  assert.equal(start.state, 'starting');
  const route = `/agy/enrollments/${start.id}`;
  time += 2000;
  const { json: waiting } = await api('GET', route);
  assert.equal(waiting.state, 'awaiting-code');
  const code = 'synthetic-demo-oauth-code-700';
  const { json: verifying } = await api('POST', `${route}/code`, { code });
  assert.equal(verifying.state, 'verifying');
  assert.equal(verifying.loginUrl, null);
  time += 2000;
  assert.equal((await api('GET', route)).json.state, 'done');
  assert.equal((await api('POST', '/setup/agy', { enrollmentId: start.id })).json.steps[4].status, 'done');
  const { json: after } = await api('GET', '/agy');
  assert.equal(after.enrollment.state, 'done');
  assert.equal(after.accounts.length, 3);
  await api('PUT', '/agy/active', { accountId: 'acct3' });
  await api('POST', '/agy/usage/refresh');
  const { json: changed } = await api('GET', '/agy');
  assert.equal(changed.accounts[2].active, true);
  assert.equal(changed.accounts[2].usageAt, new Date(time).toISOString());
  const { json: next } = await api('POST', '/agy/enrollments');
  assert.equal((await api('DELETE', `/agy/enrollments/${next.id}`)).json.state, 'cancelled');
  assert.equal(Number(responses.join('\n').includes(code)), 0);
});

test('假后端可模拟探测模型、外部版本更新、慢验证、限速及手动重启', async () => {
  let now = 0;
  const client = fixture({ slowVerify: 10, needsProbeModel: true, conflict: true,
    rateLimit: true, manualRestart: true, now: () => now });
  await signUp(client);
  const { api, session } = client;
  const needed = await api('POST', '/stations', station, { expected: 422 });
  assert.deepEqual(needed.json.error.details, { needsProbeModel: true });
  const failed = (await api('GET', '/stations')).json.stations[0];
  assert.equal(failed.verification.error.kind, 'needs_probe_model');
  const model = 'probe-demo';
  const verified = (await api('POST', `/stations/${failed.id}/verify`, { probeModel: model })).json;
  assertStation(verified, 'ok', 'tiny-request');
  const { revision, ...chains } = (await api('GET', '/chains')).json;
  chains.main = [{ station: failed.id, model }];
  await api('PUT', '/chains', { expectedRevision: revision, ...chains }, { expected: 409 });
  const updated = (await api('GET', '/chains')).json;
  assert.deepEqual((await api('PUT', '/chains', { expectedRevision: updated.revision, ...chains })).json, { revision: 2 });
  const result = (await api('POST', '/engine/restart')).json;
  assert.equal(result.restarted, false);
  assert.ok(result.instructions);
  await api('POST', '/auth/logout', undefined, { expected: 204 });
  await session();
  const throttled = await api('POST', '/auth/login', { password }, { expected: 429 });
  assert.deepEqual(throttled.json.error.details, { retryAfterSec: 5 });
  now = 5000;
  await api('POST', '/auth/login', { password }, { expected: 204 });
});

test('假后端保留未通过验证的站点', async () => {
  const client = fixture({ verifyFailure: true });
  await signUp(client);
  const result = (await client.api('POST', '/stations', station)).json;
  assertStation(result, 'failed', null);
  assert.equal(result.verification.error.kind, 'auth');
  assert.equal((await client.api('GET', '/stations')).json.stations[0].status, 'failed');
});

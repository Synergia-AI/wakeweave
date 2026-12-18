// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const { spawn, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { createHttpTransport } = require('../../../../core/transport/http-transport.js');
const { backgroundDispatcher, backgroundFetchInit } = require('../../../../providers/helpers/provider-background-transport.js');
const { createTelegramTransport } = require('../../../../channels/telegram/transport/bridge-telegram-transport.cjs');
const { transportCause } = require('../../../../channels/telegram/transport/telegram-dispatcher.js');

const base = 'http://fixture.invalid';
function socketPair(t) {
  const children = [];
  t.after(() => Promise.all(children.map(child => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const done = new Promise(resolve => child.once('exit', resolve));
    child.kill();
    return done;
  })));
  function open() {
    const child = spawn(process.execPath, [require.resolve('./http-peer.cjs')], {
      stdio: ['ignore', 'ignore', 'inherit', 'pipe'],
    });
    children.push(child);
    return child.stdio[3];
  }
  t.mock.method(http.Agent.prototype, 'createConnection', open);
  // 默认 fetch 也连同一 HTTP 对端，作为报文字节对照；只替换两端的建连方式。
  t.mock.method(net, 'connect', () => {
    const socket = open();
    process.nextTick(() => socket.emit('connect'));
    return socket;
  });
}

function transport(t, overrides) {
  const dispatcher = createHttpTransport({ ...backgroundDispatcher().policy, ...overrides });
  t.after(() => dispatcher.close());
  return dispatcher;
}

test('首个后台请求就有完整策略，探活的短预算不会改写折叠预算', () => {
  const pool = backgroundDispatcher();
  assert.deepEqual(pool.policy, { headersTimeout: 600000, bodyTimeout: 600000, keepAliveTimeout: 10000, connectTimeout: 15000 });
  assert.equal(backgroundFetchInit({}).dispatcher, pool);
  assert.equal(backgroundDispatcher(20000).policy.headersTimeout, 60000);
  assert.equal(backgroundDispatcher(700000).policy.bodyTimeout, 700000);
  assert.equal(backgroundDispatcher(), pool);
});

test('策略缺项在构造时失败，陌生派发契约在进程启动时只告警一次', () => {
  assert.throws(() => createHttpTransport({}), /HTTP 连接策略无效/);
  const probe = spawnSync(process.execPath, ['-e', `
    Object.defineProperty(process.versions, 'undici', { value: '999.0.0' });
    require(process.argv[1]).backgroundDispatcher(20000);
  `, require.resolve('../../../../providers/helpers/provider-background-transport.js')], { encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(probe.stderr.split('派发契约尚未验证').length - 1, 1);
  const missing = spawnSync(process.execPath, ['-e', `
    require('node:https').request = undefined;
    require(process.argv[1]);
  `, require.resolve('../../../../providers/helpers/provider-background-transport.js')], { encoding: 'utf8' });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /运行时缺少标准库请求接口/);
  assert.throws(() => backgroundDispatcher().dispatch({ origin: base }, {}), /派发回调不兼容/);
});

test('后台实际复用窗口、响应头期限和响应体停顿', async t => {
  socketPair(t);
  const policy = transport(t, { keepAliveTimeout: 500 });
  async function request(path, dispatcher = policy) { return (await fetch(base + path, { dispatcher })).json(); }
  const first = await request('/');
  assert.equal((await request('/')).socket, first.socket);
  await delay(650);
  assert.notEqual((await request('/')).socket, first.socket);
  const short = transport(t, { headersTimeout: 40, bodyTimeout: 80 });
  await assert.rejects(request('/?delay=200', short), e => e instanceof TypeError && e.cause.code === 'UND_ERR_HEADERS_TIMEOUT');
  assert.equal((await request('/?delay=200', backgroundDispatcher())).ok, true);
  const res = await fetch(base + '/stall', { dispatcher: transport(t, { bodyTimeout: 80 }) });
  await assert.rejects(res.text(), e => e.cause.code === 'UND_ERR_BODY_TIMEOUT');
});

test('后台请求与默认 fetch 逐字段逐字节对照实际请求头和正文', async t => {
  socketPair(t);
  for (const init of [
    {}, { method: 'POST' },
    { method: 'POST', headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json', 'X-Probe': 'Mixed' },
      body: JSON.stringify({ message: '一行\n二行' }) },
  ]) {
    const control = await (await fetch(base + '/echo', init)).json();
    const background = await (await fetch(base + '/echo', backgroundFetchInit(init))).json();
    assert.deepEqual(background.rawHeaders, control.rawHeaders);
    assert.equal(background.body, control.body);
  }
});

test('保持非法连接头及正文长度不符的 fetch 错误码', async t => {
  socketPair(t);
  for (const [headers, code] of [
    [{ 'Content-Length': '99' }, 'UND_ERR_REQ_CONTENT_LENGTH_MISMATCH'],
    [{ 'Transfer-Encoding': 'chunked' }, 'UND_ERR_INVALID_ARG'],
    [{ Expect: '100-continue' }, 'UND_ERR_NOT_SUPPORTED'],
  ]) {
    await assert.rejects(fetch(base, backgroundFetchInit({ method: 'POST', body: '短', headers })),
      error => error instanceof TypeError && error.message === 'fetch failed' && error.cause?.code === code);
  }
});

test('Bot API 真实入口复用默认连接，保留 JSON 和二进制上传', async t => {
  socketPair(t);
  const api = 'http://telegram.fixture.invalid';
  const tg = createTelegramTransport({ api, checkLegacyUpload: async () => {} });
  const params = { chat_id: 7, text: '测试\n字节' };
  const first = await tg('sendMessage', params);
  const sockets = new Set([first.socket]);
  for (let i = 0; i < 4; i++) sockets.add((await tg('sendMessage', params)).socket);
  assert.ok(sockets.size < 5, `五次 Bot API 请求用了 ${sockets.size} 条连接`);
  const control = await (await fetch(api + '/sendMessage', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params),
  })).json();
  assert.ok(sockets.has(control.socket), 'Bot API 与默认 fetch 共享连接池');
  assert.deepEqual(first.rawHeaders, control.rawHeaders);
  assert.equal(first.body, control.body);
  assert.equal(first.headers['content-type'], 'application/json');
  assert.equal(Buffer.from(first.body, 'base64').toString(), JSON.stringify(params));
  const bytes = Buffer.from([0, 255, 13, 10, 23]);
  const upload = await tg('sendDocument', { chat_id: 7 }, { data: bytes, fileName: 'test.bin' });
  const raw = Buffer.from(upload.body, 'base64');
  assert.ok(raw.includes(bytes));
  assert.ok(raw.includes(Buffer.from('name="document"; filename="test.bin"')));
  assert.ok(raw.includes(Buffer.from(upload.headers['content-type'].split('boundary=')[1])));
});

test('fetch 处理流式响应、压缩、307 重放和取消', { timeout: 30000 }, async t => {
  socketPair(t);
  const dispatcher = transport(t, {});
  const stopStream = new AbortController();
  const partial = await fetch(base + '/sse?hold', { dispatcher, signal: stopStream.signal });
  const partialReader = partial.body.getReader();
  assert.equal(Buffer.from((await partialReader.read()).value).toString(), 'data: 甲\n\n');
  stopStream.abort();
  await assert.rejects(partialReader.read(), { name: 'AbortError' });
  const stream = await fetch(base + '/sse', { dispatcher });
  const reader = stream.body.getReader();
  let text = '';
  for (;;) {
    const item = await reader.read();
    if (item.done) break;
    text += Buffer.from(item.value).toString();
  }
  assert.equal(text, 'data: 甲\n\ndata: 乙\n\n');
  assert.equal(await (await fetch(base + '/gzip', { dispatcher })).text(), '压缩响应');
  const body = '测试\u0000重放';
  const redirected = await fetch(base + '/redirect', { method: 'POST', headers: { 'x-sample': 'case-Sensitive' }, body, dispatcher });
  const echoed = await redirected.json();
  assert.equal(redirected.redirected, true);
  assert.equal(echoed.headers['x-sample'], 'case-Sensitive');
  assert.equal(echoed.method, 'POST');
  assert.deepEqual(Buffer.from(echoed.body, 'base64'), Buffer.from(body));
  const stop = new AbortController();
  const stalled = await fetch(base + '/stall', { dispatcher, signal: stop.signal });
  stop.abort();
  await assert.rejects(stalled.text(), { name: 'AbortError' });
  const beforeHeaders = new AbortController();
  const reason = new Error('撤回');
  const pending = fetch(base + '/?delay=300', { dispatcher, signal: beforeHeaders.signal });
  beforeHeaders.abort(reason);
  await assert.rejects(pending, error => error === reason);
  await assert.rejects(fetch(base + '/reset', { dispatcher }), e => e.message === 'fetch failed' && e.cause?.code === 'ECONNRESET');
});

test('Bot API 默认 fetch 的 ECONNRESET 仍显示在底层诊断中', async t => {
  t.mock.method(net, 'connect', () => {
    const socket = new net.Socket();
    const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    process.nextTick(() => socket.destroy(reset));
    return socket;
  });
  const tg = createTelegramTransport({ api: 'http://reset.fixture.invalid' });
  await assert.rejects(tg('getMe', {}), e => e.message === 'fetch failed' && transportCause(e) === ' [ECONNRESET]');
});

test('TLS 已取得 socket 但握手没有完成时，先触发建连超时', async t => {
  // 对端读取字节但不应答 TLS。单独交给父进程持有，不依赖任何外网地址。
  t.mock.method(https.Agent.prototype, 'createConnection', () => {
    const child = spawn(process.execPath, ['-e', "new (require('node:net').Socket)({fd:3,readable:true,writable:true}).resume()"], {
      stdio: ['ignore', 'ignore', 'inherit', 'pipe'],
    });
    t.after(() => child.kill());
    return tls.connect({ socket: child.stdio[3] });
  });
  const dispatcher = transport(t, { connectTimeout: 100 });
  await assert.rejects(fetch('https://fixture.invalid', { dispatcher, signal: AbortSignal.timeout(3000) }),
    e => e instanceof TypeError && e.cause.code === 'UND_ERR_CONNECT_TIMEOUT');
});

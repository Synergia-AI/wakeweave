// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { createPeer } = require('./http-peer.cjs');
const { createHttpTransport } = require('../../../../core/transport/http-transport.js');
const { backgroundDispatcher, backgroundFetchInit } = require('../../../../providers/helpers/provider-background-transport.js');
const { createTelegramTransport } = require('../../../../channels/telegram/transport/bridge-telegram-transport.cjs');

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections?.();
  }));
  return '127.0.0.1:' + server.address().port;
}

test('默认 fetch 在 300 秒截断；生产后台策略能收到同一对端在 305 秒才返回的响应头', { timeout: 360000 }, async t => {
  const url = 'http://' + await listen(t, createPeer()) + '/?delay=305000';
  const [_, response] = await Promise.all([
    assert.rejects(fetch(url), error => error.cause?.code === 'UND_ERR_HEADERS_TIMEOUT'),
    fetch(url, backgroundFetchInit({ signal: AbortSignal.timeout(350000) })),
  ]);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, true);
});

test('真实 TCP 对端观察后台 10 秒复用窗口和 Telegram 默认池复用', async t => {
  const url = 'http://' + await listen(t, createPeer());
  const background = () => fetch(url, backgroundFetchInit({})).then(r => r.json());
  const first = await background();
  assert.equal((await background()).socket, first.socket);
  await delay(10500);
  assert.notEqual((await background()).socket, first.socket);
  const tg = createTelegramTransport({ api: url });
  const sockets = new Set();
  for (let i = 0; i < 5; i++) sockets.add((await tg('getMe', {})).socket);
  assert.ok(sockets.size < 5, `五次 Bot API 请求用了 ${sockets.size} 条连接`);
});

test('TCP 已接通但没有 TLS 应答时，连接期限先于响应期限终止握手', async t => {
  const server = net.createServer(socket => socket.resume());
  const address = await listen(t, server);
  const dispatcher = createHttpTransport({ ...backgroundDispatcher().policy, connectTimeout: 200 });
  t.after(() => dispatcher.close());
  await assert.rejects(fetch('https://' + address, { dispatcher, signal: AbortSignal.timeout(5000) }),
    e => e.cause?.code === 'UND_ERR_CONNECT_TIMEOUT');
});

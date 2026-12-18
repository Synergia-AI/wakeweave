// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const path = require('node:path');
const { createConsoleClient } = require('../../helpers/console-http.cjs');
const { fixture, api, authenticate, bytes, json, password, newPassword } = require('../../helpers/console-server-fixture.cjs');

test('领取码只能用一次，领码会话限设口令，十二小时空闲失效', async t => {
  const f = fixture(t);
  const first = await createConsoleClient(t, f.server());
  await api(first, 'GET', '/session');
  const code = bytes(f.codeFile).trim();
  await api(first, 'POST', '/setup/claim', { code });
  await api(first, 'GET', '/session');
  await api(first, 'GET', '/chains', undefined, 401);
  await api(first, 'POST', '/setup/claim', { code }, 403);
  await api(first, 'POST', '/auth/password', { password: 'short' }, 422);
  await api(first, 'POST', '/auth/password', { password });
  await api(first, 'GET', '/session');
  f.advance(12 * 60 * 60 * 1000 + 10);
  await api(first, 'GET', '/stations', undefined, 401);
  assert.equal((await api(first, 'GET', '/session')).authenticated, false);
  const reopened = await createConsoleClient(t, f.server());
  await api(reopened, 'GET', '/session');
  await api(reopened, 'POST', '/setup/claim', { code }, 403);
  assert.equal(f.log.length, 1);
});

test('领取码十五分钟到期，缺少 CSRF 或头值不符时拒绝写入', async t => {
  const f = fixture(t);
  const client = await createConsoleClient(t, f.server());
  const code = bytes(f.codeFile).trim();
  // 重开从文件修改时间恢复期限，写盘时间要与首次发码的夹具时钟一致。
  const issuedAt = new Date(f.now());
  fs.utimesSync(f.codeFile, issuedAt, issuedAt);
  assert.equal((await client.send('POST', '/setup/claim', { body: { code } })).body.error.code, 'csrf');
  await api(client, 'GET', '/session');
  assert.equal((await client.send('POST', '/setup/claim',
    { headers: { 'x-console-csrf': 'not-the-token' }, body: { code } })).body.error.code, 'csrf');
  f.advance(15 * 60_000 + 100);
  await api(client, 'POST', '/setup/claim', { code }, 403);
  const reopened = await createConsoleClient(t, f.server());
  const current = bytes(f.codeFile).trim();
  assert.notEqual(current, code);
  assert.deepEqual(f.log, ['已生成控制台领取码。', '已更新控制台领取码。']);
  await authenticate(reopened, current);
});

test('登录按来源退避，改密需要当前口令并撤销旧会话', async t => {
  const f = fixture(t);
  const server = f.server();
  const admin = await createConsoleClient(t, server);
  await authenticate(admin, bytes(f.codeFile).trim());
  const oldCookie = admin.getCookie();
  await api(admin, 'POST', '/auth/password', { password: newPassword }, 403);
  await api(admin, 'POST', '/auth/password', { password: newPassword, currentPassword: password });
  await api(admin, 'GET', '/session');
  assert.equal((await admin.send('GET', '/stations', { headers: { cookie: oldCookie } })).status, 401);
  await api(admin, 'POST', '/auth/logout');
  await api(admin, 'GET', '/session');

  await api(admin, 'POST', '/auth/login', { password }, 401);
  const limited = await api(admin, 'POST', '/auth/login', { password: newPassword }, 429);
  assert.deepEqual(limited.error.details, { retryAfterSec: 1 });
  f.advance(1000);
  await api(admin, 'POST', '/auth/login', { password }, 401);
  const again = await admin.send('POST', '/auth/login', { body: { password: newPassword },
    headers: { 'x-forwarded-for': '203.0.113.2' } });
  assert.deepEqual(again.body.error.details, { retryAfterSec: 2 });
  f.advance(2000);
  await api(admin, 'POST', '/auth/login', { password: newPassword });
  assert.equal((await api(admin, 'GET', '/session')).authenticated, true);
  const loggedOutCookie = admin.getCookie();
  await api(admin, 'POST', '/auth/logout');
  assert.equal((await admin.send('GET', '/stations', { headers: { cookie: loggedOutCookie } })).status, 401);
});

test('续期五分钟合并落盘，内存与重开均按实际空闲时间过期', async t => {
  const f = fixture(t);
  const server = f.server();
  const client = await createConsoleClient(t, server);
  await authenticate(client, bytes(f.codeFile).trim());
  const file = path.join(f.root, 'console/auth.json');
  const initial = bytes(file);
  const activeCookie = client.getCookie();
  f.advance(299_999);
  await api(client, 'GET', '/stations');
  assert.equal(bytes(file), initial);
  f.advance(1);
  await api(client, 'GET', '/stations');
  const persisted = bytes(file);
  assert.notEqual(persisted, initial);
  f.advance(299_999);
  await api(client, 'GET', '/stations');
  assert.equal(bytes(file), persisted);
  f.advance(12 * 60 * 60_000 - 299_998);
  const reopened = await createConsoleClient(t, f.server());
  assert.equal((await reopened.send('GET', '/session', { headers: { cookie: activeCookie } })).body.sessionType, 'guest');
  await api(client, 'GET', '/stations');
  assert.notEqual(bytes(file), persisted);
  const renewed = await createConsoleClient(t, f.server());
  assert.equal((await renewed.send('GET', '/session', { headers: { cookie: activeCookie } })).body.sessionType, 'admin');
  const secondRenewal = bytes(file);
  f.advance(1);
  await api(client, 'GET', '/stations');
  assert.equal(bytes(file), secondRenewal);
  server.emit('close');
  assert.notEqual(bytes(file), secondRenewal);
  await api(client, 'POST', '/auth/logout');
  assert.deepEqual(json(file).sessions, {});
});

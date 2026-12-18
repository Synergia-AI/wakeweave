// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createConsoleServer } = require('../../../services/console/server/index.cjs');
const { createConsoleClient } = require('../../helpers/console-http.cjs');

test('不同来源同时登录时限制派生计算，并保留来源各自的退避', { skip: process.env.CONSOLE_TEST_HTTP === '1' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'console-security-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const webRoot = path.join(root, 'web');
  fs.mkdirSync(webRoot);
  let now = Date.now();
  const server = createConsoleServer({ root, webRoot, now: () => now, log() {} });
  const client = await createConsoleClient(t, server);
  const password = 'fixture console password';
  const code = fs.readFileSync(path.join(root, 'console', 'setup-code'), 'utf8').trim();
  await client.send('GET', '/session');
  assert.equal((await client.send('POST', '/setup/claim', { body: { code } })).status, 200);
  await client.send('GET', '/session');
  assert.equal((await client.send('POST', '/auth/password', { body: { password } })).status, 200);
  await client.send('GET', '/session');
  assert.equal((await client.send('POST', '/auth/logout')).status, 200);
  await client.send('GET', '/session');

  const send = (last, value = 'incorrect fixture password') => client.send('POST', '/auth/login', {
    address: `192.0.2.${last}`, body: { password: value },
  });
  const results = await Promise.all(Array.from({ length: 12 }, (_, index) => send(index + 1)));
  assert.deepEqual(results.map(result => result.status), [401, 401, ...Array(10).fill(429)]);
  assert.equal(results[2].body.error.details.retryAfterSec, 1);
  assert.equal((await send(1)).status, 429);
  now += 1_000;
  assert.equal((await send(1)).status, 401);
  assert.equal((await send(1)).body.error.details.retryAfterSec, 2);
  assert.equal((await send(3, password)).status, 200);
});

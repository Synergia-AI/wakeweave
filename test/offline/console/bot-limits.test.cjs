// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createBotLimitsSettings } = require('../../../core/config/bot-limits-settings.js');
const { installDeployProfile, installedDeployProfile } = require('../../../core/contracts/deploy-profile.js');
const { example, saved, invalidJsonValues } = require('../../fixtures/bot-limits-hub.cjs');
const { createConsoleClient } = require('../../helpers/console-http.cjs');
const { fixture, api, authenticate, bytes, project } = require('../../helpers/console-server-fixture.cjs');

const endpoint = '/bot-limits';
const person = 'agent';
const owner = 'owner';
const now = () => 1700000000000;
const hash = raw => createHash('sha256').update(raw).digest('hex');
const changesFor = (expectedRevision, ...changes) => ({ expectedRevision, changes });

const installed = installedDeployProfile() ?? installDeployProfile(require('../../../deploy/profiles/example/index.cjs').deployProfile);
const { createBotLimits, DEFAULT_FILE } = require('../../../channels/telegram/group/bot-limits.cjs');
const { createBotLimitPolicy } = require('../../../channels/telegram/group/group-bot-run-state.cjs');

function testConsole(t, options) {
  const f = fixture(t);
  const file = path.join(f.root, 'bot-limits.json');
  const botLimits = createBotLimitsSettings({ file, person, owner, now });
  return { ...f, file, server: f.server({ botLimits, ...options }) };
}

function bridgeProbe(root, script, { profile = 'example', override } = {}) {
  const selected = profile === 'example' ? profile : path.join(project, 'deploy/profiles/example/docker.cjs');
  const env = { ...process.env, AGENT_DEPLOY_ROOT: root, AGENT_DEPLOY_PROFILE: selected,
    OPENSSL_CONF: process.env.OPENSSL_CONF || '/dev/null' };
  if (override) env.PROJECT_BOT_LIMITS_FILE = override;
  else delete env.PROJECT_BOT_LIMITS_FILE;
  return execFileSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    require('./apps/shared/install-agent-deploy-profile.js');
    const { createBotLimits } = require('./channels/telegram/group/bot-limits.cjs');
    const { createBotLimitPolicy } = require('./channels/telegram/group/group-bot-run-state.cjs');
    const reader = createBotLimits({ person: 'agent' });
    ${script}
  `], { cwd: project, env, encoding: 'utf8' });
}

test('节拍写权限与控制台一致，领取者、访客和匿名不能写', async t => {
  const origin = 'https://console.example.invalid';
  const f = testConsole(t, { publicOrigin: origin });
  const transport = await createConsoleClient(t, f.server);
  const client = { send: (method, route, options) => transport.send(method, route, {
    ...options, headers: { origin, ...options?.headers },
  }) };
  const body = changesFor(null, { value: 4 });
  assert.equal((await api(client, 'PATCH', endpoint, body, 403)).error.code, 'csrf');
  const guest = await api(client, 'GET', '/session');
  assert.equal(guest.botLimitsEnabled, true);
  assert.equal(guest.sessionType, 'guest');
  assert.equal((await api(client, 'PATCH', endpoint, body, 401)).error.code, 'unauthenticated');
  assert.equal((await api(client, 'GET', endpoint, undefined, 401)).error.code, 'unauthenticated');
  await api(client, 'POST', '/setup/claim', { code: bytes(f.codeFile).trim() });
  assert.equal((await api(client, 'GET', '/session')).sessionType, 'claim');
  assert.equal((await api(client, 'PATCH', endpoint, body, 401)).error.code, 'unauthenticated');
  await api(client, 'POST', '/auth/password', { password: 'fixture console password' });
  assert.equal((await api(client, 'GET', '/session')).sessionType, 'admin');
  assert.equal((await client.send('PATCH', endpoint, { body, omitCsrf: true })).body.error.code, 'csrf');
  assert.equal((await client.send('PATCH', endpoint, { body, headers: { origin: 'https://other.example.invalid' } }))
    .body.error.code, 'csrf');
  assert.equal(fs.existsSync(f.file), false);
  assert.equal((await api(client, 'PATCH', endpoint, body)).familyDefault, 4);
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o644);
});

test('缺表、连写与删除逐级回退，实际桥在两种公开档案读取同一份文件', async t => {
  const f = testConsole(t);
  const client = await createConsoleClient(t, f.server);
  await authenticate(client, bytes(f.codeFile).trim());
  const unconfigured = await client.send('GET', endpoint);
  assert.equal(unconfigured.status, 200);
  assert.equal(unconfigured.headers['cache-control'], 'no-store');
  assert.equal(unconfigured.body.status, 'unconfigured');
  assert.equal(unconfigured.body.revision, null);
  const reader = createBotLimits({ file: f.file, person });
  assert.equal(reader.limitFor('new-room'), null);
  bridgeProbe(f.root, `
    assert.equal(reader.file, require('node:path').join(process.env.AGENT_DEPLOY_ROOT, 'bot-limits.json'));
    assert.deepEqual(createBotLimitPolicy({ flowLimitFor: () => null }, reader)('new-room', {}), { limit: 3, source: 'legacy' });
  `);
  const latest = await api(client, 'PATCH', endpoint, changesFor(null,
    { value: 9 }, { person, value: 5 }, { person, chatId: 'new-room', value: 0 }));
  assert.equal(latest.groups[0].chatId, 'new-room');
  assert.equal(latest.revision, hash(fs.readFileSync(f.file)));
  assert.deepEqual(reader.limitFor('new-room'), { limit: Infinity, source: 'group' });
  const read = `assert.equal(reader.file, require('node:path').join(process.env.AGENT_DEPLOY_ROOT, 'bot-limits.json'));`;
  bridgeProbe(f.root, read + `assert.deepEqual(reader.limitFor('new-room'), { limit: Infinity, source: 'group' });`, { profile: 'docker' });
  const cleared = await api(client, 'PATCH', endpoint, changesFor(latest.revision, { person, chatId: 'new-room', value: null }));
  assert.deepEqual(reader.limitFor('new-room'), { limit: 5, source: 'person_default' });
  const memberCleared = await api(client, 'PATCH', endpoint, changesFor(cleared.revision, { person, value: null }));
  assert.deepEqual(reader.limitFor('new-room'), { limit: 9, source: 'family_default' });
  await api(client, 'PATCH', endpoint, changesFor(memberCleared.revision, { value: null }));
  const policy = createBotLimitPolicy({ flowLimitFor: () => null }, reader);
  assert.deepEqual(policy('new-room', { maxConsecutiveBotMessages: 6 }), { limit: 6, source: 'legacy' });
  fs.writeFileSync(f.file, '{损坏');
  assert.deepEqual(policy('new-room', { maxConsecutiveBotMessages: 7 }), { limit: 7, source: 'legacy' });
  const invalid = await api(client, 'GET', endpoint, undefined, 503);
  assert.equal(invalid.error.code, 'bot_limits_unavailable');
  assert.ok(invalid.error.details.message_zh);
  assert.equal((await api(client, 'PATCH', endpoint, changesFor(cleared.revision, { value: 7 }), 503)).error.code, 'bot_limits_unavailable');
  assert.equal(bytes(f.file), '{损坏');
});

test('记忆服务示例可直接读取，更新保留其他成员并匹配规范字节', async t => {
  const f = testConsole(t);
  const client = await createConsoleClient(t, f.server);
  await authenticate(client, bytes(f.codeFile).trim());
  fs.writeFileSync(f.file, example);
  bridgeProbe(f.root, `assert.deepEqual(reader.limitFor('example-room'), { limit: 2, source: 'group' });`);
  assert.equal((await api(client, 'GET', endpoint)).revision, hash(example));
  const multi = JSON.parse(example);
  multi.people.peer = { default: 7, groups: { 'example-room': 8 } };
  multi.groups[0].members.push('peer');
  multi.people.agent.groups[2] = 2;
  multi.people.agent.groups[10] = 1;
  const raw = JSON.stringify(multi);
  fs.writeFileSync(f.file, raw);
  const update = await api(client, 'PATCH', endpoint, changesFor(hash(raw), { person, chatId: 'example-room', value: 0 }));
  assert.equal(bytes(f.file), saved);
  assert.equal(update.revision, hash(saved));
  assert.deepEqual(update.people.peer, multi.people.peer);
});

test('未启用节拍的档案保持原桥校验与控制台路由', async t => {
  const f = fixture(t);
  const client = await createConsoleClient(t, f.server());
  await authenticate(client, bytes(f.codeFile).trim());
  assert.equal((await api(client, 'GET', '/session')).botLimitsEnabled, undefined);
  assert.equal((await api(client, 'GET', endpoint, undefined, 404)).error.code, 'not_found');
  assert.equal((await api(client, 'PATCH', endpoint, changesFor(null, { value: 1 }), 404)).error.code, 'not_found');
  const active = path.join(f.root, 'override.json');
  fs.writeFileSync(active, example);
  bridgeProbe(f.root, `
    const fs = require('node:fs');
    assert.equal(reader.file, process.env.PROJECT_BOT_LIMITS_FILE);
    const stamp = new Date(1700000000000);
    fs.utimesSync(reader.file, stamp, stamp);
    assert.equal(reader.limitFor('example-room').limit, 2);
    const replacement = reader.file + '.next';
    fs.writeFileSync(replacement, fs.readFileSync(reader.file, 'utf8').replace('"example-room": 2', '"example-room": 5'));
    fs.utimesSync(replacement, stamp, stamp);
    fs.renameSync(replacement, reader.file);
    assert.equal(reader.limitFor('example-room').limit, 5);
    fs.writeFileSync(reader.file, JSON.stringify({ version: 1, familyDefault: 6 }));
    assert.deepEqual(reader.limitFor('example-room'), { limit: 6, source: 'family_default' });
    fs.writeFileSync(reader.file, JSON.stringify({ familyDefault: 7, people: { agent: { groups: {} } } }));
    assert.deepEqual(reader.limitFor('constructor'), { limit: 7, source: 'family_default' });
  `, { override: active });
  assert.equal(DEFAULT_FILE, installed.paths.telegramBotLimitsFile);
  if (!installed.console?.botLimits) {
    const reader = createBotLimits({ file: active, person });
    assert.equal(reader.limitFor('example-room'), null);
    fs.writeFileSync(active, JSON.stringify({ ...JSON.parse(example), version: 1 }));
    assert.deepEqual(reader.limitFor('example-room'), { limit: 2, source: 'group' });
  }
});

test('冲突带最新状态，非法值和批内后段错误均不写文件', async t => {
  const f = testConsole(t);
  const client = await createConsoleClient(t, f.server);
  await authenticate(client, bytes(f.codeFile).trim());
  const initial = await api(client, 'PATCH', endpoint, changesFor(null, { value: 6 }));
  const clients = await Promise.all([2, 3].map(value => client.send('PATCH', endpoint, {
    body: changesFor(initial.revision, { value }),
  })));
  assert.deepEqual(clients.map(item => item.status).sort(), [200, 409]);
  const conflict = clients.find(item => item.status === 409).body.error;
  const current = await api(client, 'GET', endpoint);
  assert.equal(conflict.code, 'bot_limits_conflict');
  assert.deepEqual(conflict.details.latest, current);
  for (const value of invalidJsonValues) {
    const response = await client.send('PATCH', endpoint, { chunks: [
      `{"expectedRevision":"${current.revision}","changes":[{"value":8},{"person":"agent","value":${value}}]}`,
    ] });
    assert.equal(response.status, 422, value);
    assert.equal(response.body.error.code, 'bot_limits_value', value);
    assert.ok(response.body.error.message && response.body.error.details.message_zh, value);
  }
  assert.equal((await api(client, 'PATCH', endpoint, changesFor(current.revision,
    { person: 'peer', value: 1 }), 422)).error.code, 'bot_limits_invalid');
  assert.equal(hash(fs.readFileSync(f.file)), current.revision);
});

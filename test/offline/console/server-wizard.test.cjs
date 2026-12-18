// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { ids } = require('../../helpers/fictional-cast.cjs');
const { createConsoleClient } = require('../../helpers/console-http.cjs');
const {
  fixture, api, authenticate, bytes, json, mode, project, exampleNames, password, fakeToken, firstKey, secondKey, badKey,
} = require('../../helpers/console-server-fixture.cjs');

test('向导、部署读法、权限和凭据零回显', async t => {
  const f = fixture(t);
  const client = await createConsoleClient(t, f.server());
  const code = bytes(f.codeFile).trim();
  assert.equal(mode(f.codeFile), 0o600);
  assert.deepEqual(f.log, ['已生成控制台领取码。']);
  await authenticate(client, code);

  assert.equal((await api(client, 'GET', '/setup/state')).current, 'telegram');
  await api(client, 'POST', '/setup/finish', {}, 422);
  const rejectedToken = '123457:test-CONSOLE-rejected-token';
  const telegramError = await api(client, 'PUT', '/setup/telegram', { botToken: rejectedToken, ownerId: String(ids.user01) }, 422);
  assert.equal(telegramError.error.code, 'verify_failed');
  assert.deepEqual(await api(client, 'PUT', '/setup/telegram', { botToken: fakeToken, ownerId: ids.user01 }),
    { bot: { id: 123456, username: 'example_console_bot' } });
  assert.deepEqual(f.telegramCalls.at(-1),
    { url: `https://fake-telegram.example.invalid/bot${fakeToken}/getMe`, redirect: 'error' });

  const a = (await api(client, 'POST', '/stations', { label: 'Alpha', baseUrl: 'https://alpha.example.invalid/v1',
    apiKey: firstKey })).station;
  const needs = await api(client, 'POST', '/stations', { label: 'Bravo', baseUrl: 'https://probe.example.invalid/',
    apiKey: secondKey }, 422);
  assert.deepEqual(needs.error.details, { needsProbeModel: true });
  assert.equal((await api(client, 'GET', '/stations')).stations[1].status, 'failed');
  const b = (await api(client, 'POST', '/stations/bravo/verify', { probeModel: 'm-back' })).station;
  assert.equal(b.status, 'ok');
  assert.deepEqual((await api(client, 'PATCH', '/stations/bravo', { label: 'Bravo backup' })).station.models, b.models);

  const entryA = { station: a.id, model: 'm-main' };
  const entryB = { station: b.id, model: 'm-back' };
  const entries = { main: [entryA, entryB], group: { primary: entryA, fallback: [entryB], slowTimeoutMs: 9000 },
    background: [entryB] };
  assert.deepEqual(await api(client, 'PUT', '/chains', { ...entries, expectedRevision: 0 }), { revision: 1 });
  assert.deepEqual(await api(client, 'GET', '/chains'), { revision: 1, ...entries });
  assert.equal((await api(client, 'PUT', '/chains', { ...entries, expectedRevision: 0 }, 409)).error.code, 'conflict');
  assert.equal((await api(client, 'PUT', '/chains', { ...entries, main: [entryA, entryA], expectedRevision: 1 }, 422)).error.field, 'main');
  assert.deepEqual((await api(client, 'DELETE', '/stations/bravo', {}, 409)).error.details.usedBy,
    ['main', 'group', 'background']);

  const echo = await api(client, 'POST', '/stations', { label: 'Echo', baseUrl: 'https://echo.example.invalid/',
    apiKey: badKey });
  assert.deepEqual(echo.station.models, ['echo [redacted]']);
  assert.deepEqual((await api(client, 'GET', '/stations')).stations.at(-1).models, ['echo [redacted]']);
  await api(client, 'DELETE', '/stations/echo');
  assert.equal((await api(client, 'GET', '/stations')).stations.length, 2);

  assert.deepEqual(await api(client, 'GET', '/persona'), { active: 'example',
    packs: [{ id: 'example', source: 'example' }], names: exampleNames });
  const literal = '"\n; globalThis.personaFixtureExecuted = true; //';
  await api(client, 'POST', '/persona', { id: 'demo', fromPack: 'example', names: { agent: literal } });
  assert.equal((await api(client, 'GET', '/persona')).active, 'example');
  await api(client, 'PUT', '/persona/active', { id: 'demo' });
  assert.equal((await api(client, 'GET', '/persona')).names.agent, literal);
  assert.equal(globalThis.personaFixtureExecuted, undefined);
  const pack = path.join(f.root, 'console/persona/demo');
  assert.deepEqual(json(f.selectionFile), { deployProfile: 'example', keep: true, personaPack: pack });
  const { resolveDeploymentSelection } = require(path.join(f.code, 'apps/shared/deployment-selection.js'));
  assert.equal(resolveDeploymentSelection('persona', {}), fs.realpathSync(path.join(pack, 'index.js')));
  const packFiles = fs.readdirSync(path.join(project, 'persona/example')).sort();
  assert.deepEqual(fs.readdirSync(pack).sort(), packFiles);
  for (const file of packFiles) {
    assert.equal(mode(path.join(pack, file)), 0o600);
    if (file !== 'names.js') assert.equal(bytes(path.join(pack, file)), bytes(path.join(project, 'persona/example', file)));
  }
  assert.deepEqual(Object.keys(require(path.join(pack, 'names.js'))), Object.keys(exampleNames));
  assert.equal(mode(pack), 0o700);
  assert.equal(mode(path.dirname(pack)), 0o700);
  assert.equal(mode(f.selectionFile), 0o600);

  assert.deepEqual(await api(client, 'GET', '/engine/status'), { state: 'unknown', since: null, adapter: 'none' });
  assert.equal((await api(client, 'GET', '/setup/state')).current, 'agy');
  await api(client, 'POST', '/setup/finish', {}, 422);
  const skipped = await api(client, 'POST', '/setup/agy', { skip: true });
  assert.equal(skipped.current, 'finish');
  await api(client, 'POST', '/setup/finish', { syncCommandMenu: 'false' }, 422);
  const setup = await api(client, 'POST', '/setup/finish', { syncCommandMenu: false });
  assert.equal(setup.restarted, false);
  assert.match(setup.instructions, /restart the engine/iu);
  assert.deepEqual(await api(client, 'POST', '/engine/restart'), setup);
  await api(client, 'PUT', '/preferences', { locale: 'en' });
  const complete = await api(client, 'GET', '/session');
  assert.equal(complete.setupComplete, true);
  assert.equal(complete.locale, 'en');
  const progress = await api(client, 'GET', '/setup/state');
  assert.deepEqual(progress.steps.map(step => step.status), ['done', 'done', 'done', 'done', 'skipped', 'done']);
  assert.equal(progress.current, null);

  assert.deepEqual(fs.readdirSync(f.root).sort(), ['.env', 'config.json', 'console']);
  assert.equal(bytes(path.join(f.root, '.env')), `WORKDIR=/example/work\nKEEP=original\nBOT_TOKEN=${fakeToken}\n`);
  assert.deepEqual(json(path.join(f.root, 'config.json')), { allowedGroups: {}, syncCommandMenu: false, keep: { a: 1 }, privateUserIds: [String(ids.user01)] });
  assert.equal(mode(path.join(f.root, '.env')), 0o600);
  assert.equal(mode(path.join(f.root, 'config.json')), 0o600);
  const consoleDir = path.join(f.root, 'console');
  assert.deepEqual(fs.readdirSync(consoleDir).sort(), ['auth.json', 'persona', 'preferences.json', 'setup-code', 'wizard.json']);
  assert.equal(mode(consoleDir), 0o700);
  for (const file of ['auth.json', 'preferences.json', 'setup-code', 'wizard.json']) {
    assert.equal(mode(path.join(consoleDir, file)), 0o600);
  }
  assert.equal(bytes(f.codeFile), '');
  assert.deepEqual(json(path.join(consoleDir, 'preferences.json')), { locale: 'en' });
  assert.deepEqual(json(path.join(consoleDir, 'wizard.json')),
    { telegram: true, chains: true, persona: true, agy: 'skipped', finish: setup });
  const auth = json(path.join(consoleDir, 'auth.json'));
  assert.match(auth.password.salt, /^[0-9a-f]{48}$/u);
  assert.match(auth.password.hash, /^[0-9a-f]{128}$/u);
  const rawSession = client.getCookie().split('=')[1];
  assert.ok(!bytes(path.join(consoleDir, 'auth.json')).includes(rawSession));
  assert.ok(!bytes(path.join(consoleDir, 'auth.json')).includes(password));

  const outputs = JSON.stringify([client.output, f.log, f.logError]);
  for (const secret of [code, password, fakeToken, rejectedToken, firstKey, secondKey, badKey]) {
    assert.equal(outputs.includes(secret), false);
  }
});

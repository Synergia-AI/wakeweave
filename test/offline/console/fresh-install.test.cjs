// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Duplex } = require('node:stream');
const { test } = require('node:test');
const { installDeployProfile, installedDeployProfile } = require('../../../core/contracts/deploy-profile.js');
const { installPersonaPack, installedPersonaPack } = require('../../../core/contracts/persona-pack.js');
const { deployProfile: example } = require('../../../deploy/profiles/example/index.cjs');
const { personaPack } = require('../../../persona/example/index.js');
if (!installedDeployProfile()) installDeployProfile(example);
if (!installedPersonaPack()) installPersonaPack(personaPack);
const { seed } = require('../../../apps/supervisor/index.cjs');
const { superviseRuntime } = require('../../../apps/supervisor/processes.cjs');
const { createEngineRpc } = require('../../../apps/engine/agent-engine-rpc.js');
const { createConfigJsonStore } = require('../../../core/config/config-json-store.js');
const { runtimeName } = require('../../../core/contracts/runtime-identity.cjs');
const { createEnrollmentPool } = require('../../../providers/agy/accounts/agy-enrollment-pool.js');
const { createEnrollmentSessions } = require('../../../providers/agy/accounts/agy-enrollment-session.js');
const { createAgyPort } = require('../../../services/console/server/agy-port.cjs');
const { createAgyRpc } = require('../../../services/console/server/agy-rpc.cjs');
const { createConsoleClient } = require('../../helpers/console-http.cjs');
const { installConsoleDom } = require('../../helpers/console-dom.cjs');
const { fixture, api, bytes, password, fakeToken, firstKey } = require('../../helpers/console-server-fixture.cjs');
const en = require('../../../services/console/web/i18n/en.json');

function wire(onMessage) {
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      onMessage(JSON.parse(chunk.toString()), socket);
      callback();
    },
  });
  socket.send = frame => socket.push(JSON.stringify(frame) + '\n');
  queueMicrotask(() => socket.emit('connect'));
  return socket;
}

const authCode = 'synthetic-approval-only';
const label = 'acct1 · d***@example.invalid';
const loginUrl = 'https://accounts.google.com/o/oauth2/v2/auth?state=sample';

function fakeHelper({ resume }) {
  return wire((frame, socket) => {
    const stage = value => socket.send({ event: 'stage', stage: value, accountId: 'acct1' });
    switch (frame.op) {
      case 'begin':
        assert.deepEqual(frame, { v: 1, op: 'begin', poolIds: [] });
        if (resume()) {
          for (const value of ['pick-id', 'identity']) {
            socket.send({ event: 'stage', stage: value, accountId: 'acct1', resumed: true });
          }
          socket.send({ event: 'identity', label });
          socket.send({ event: 'stage', stage: 'enroll', accountId: 'acct1', resumed: true });
          socket.send({ event: 'result', ok: true, accountId: 'acct1', label });
          break;
        }
        for (const value of ['pick-id', 'login-dir', 'login-url']) stage(value);
        socket.send({ event: 'login-url', url: loginUrl });
        break;
      case 'code':
        assert.equal(frame.code, authCode);
        for (const value of ['code-sent', 'credentials', 'identity']) stage(value);
        socket.send({ event: 'identity', label });
        stage('enroll');
        socket.send({ event: 'result', ok: true, accountId: 'acct1', label });
        break;
      default: assert.fail(frame.op);
    }
  });
}

test('空部署根从英文领取到完成向导，经真实 RPC 与假登录帮手登记首号', { timeout: 30_000 }, async t => {
  let configured;
  const f = fixture(t, { liveWeb: true, seed(root) {
    assert.deepEqual(fs.readdirSync(root), []);
    configured = seed(root, path.join(root, 'control.sock'), {});
  } });
  const store = createConfigJsonStore(path.join(f.root, 'config.json'));
  assert.equal(store.read().agyMain, undefined);
  assert.equal(configured, false);
  let running = false;
  let ready = false;
  const service = { start() {}, stop() {} };
  const loadedOwners = [];
  const bridgeOwners = [];
  const menuChoices = [];
  const engine = superviseRuntime({ bridge: { ...service, start() {
    bridgeOwners.push(store.read().privateUserIds[0]);
    menuChoices.push(store.read().syncCommandMenu);
  } },
    workers: [], console: service, engine: {
    start() { running = true; loadedOwners.push(store.read().privateUserIds[0]); },
    stop() { running = false; ready = false; },
    status: () => ({ state: running ? 'running' : 'stopped', since: null, adapter: 'supervisor' }),
  } });
  engine.start({ configured });
  assert.equal(running, false);

  const executor = { config: {}, accounts: null, stateFile: path.join(f.root, 'executor.json'),
    now: Date.now, log() {}, connection: {}, notify() {}, _modelId: () => 'test-model' };
  let imported = false;
  let writable = false;
  const pool = createEnrollmentPool({ configStore: { ...store, update(...args) {
    imported = true;
    if (!writable) throw Object.assign(new Error('fixture config is read-only'), { code: 'EACCES' });
    return store.update(...args);
  } }, executor });
  const enrollment = createEnrollmentSessions({ pool, connect: () => fakeHelper({ resume: () => imported }) });
  t.after(() => { enrollment.close(); executor.accounts?.stop(); return engine.stop(); });
  const rpc = createEngineRpc({
    getEngine: () => ({ agyEnrollment: enrollment, describeModels: () => ({
      agyMain: store.read().agyMain?.enabled ? { accounts: executor.accounts?.describe() } : undefined,
    }) }),
    managementOwners: new Set(), handleAsk: assert.fail,
    respond(socket, requestId, ok, fields) { socket.send({ type: 'response', requestId, ok, ...fields }); },
  });
  const socketPath = path.join(f.root, runtimeName('engineSocketFile'));
  const agy = createAgyPort(createAgyRpc({ socketPath, connect(file) {
    assert.equal(file, socketPath);
    if (!running || !ready) throw new Error('offline fixture: engine socket unavailable');
    return wire((frame, socket) => rpc(socket, frame));
  } }), store.read);
  const client = await createConsoleClient(t, f.server({
    engine, agy, memoryStatus: async () => ({ backend: 'hub', connection: 'connected', mode: 'example', writable: false }),
  }));
  assert.equal((await api(client, 'GET', '/session')).locale, null);
  const dom = installConsoleDom(t, client);
  await import('../../../services/console/web/app.js');

  async function expectEnglish(tag, key) {
    await dom.waitFor(tag, en[key]);
    assert.equal(dom.document.documentElement.lang, 'en');
    assert.doesNotMatch(dom.main.textContent.replace('简体中文', ''), /\p{Script=Han}/u);
  }
  await expectEnglish('h1', 'auth.claim');
  const code = bytes(f.codeFile).trim();
  const claimLanguage = dom.control('select');
  assert.equal(claimLanguage.value, 'en');
  assert.match(dom.main.textContent, new RegExp(en['preferences.language'], 'u'));
  dom.control('input').value = code;
  await dom.submit();
  await expectEnglish('h1', 'auth.password');
  dom.control('input').value = password;
  await dom.submit();

  await expectEnglish('h2', 'setup.telegram');
  const telegram = dom.control('form');
  const fields = telegram.children[0].children;
  fields[0].children[1].value = fakeToken;
  fields[1].children[1].value = '1234567';
  await dom.submit(telegram);
  await dom.waitFor('p', 'Bot example_console_bot verified. Owner ID saved (unverified).');
  await dom.click(en['setup.next']);
  await expectEnglish('h2', 'station.addTitle');
  const station = (await api(client, 'POST', '/stations', { label: 'Alpha',
    baseUrl: 'https://alpha.example.invalid/v1', apiKey: firstKey })).station;
  await dom.click(en['setup.next']);
  await expectEnglish('h2', 'chain.main');
  const entry = { station: station.id, model: 'm-main' };
  await api(client, 'PUT', '/chains', { expectedRevision: 0, main: [entry],
    group: { primary: entry, fallback: [], slowTimeoutMs: 9000 }, background: [entry] });
  await dom.click(en['setup.next']);
  await expectEnglish('h2', 'persona.selection');
  await dom.submit();
  await dom.click(en['setup.next']);
  await expectEnglish('p', 'setup.agyAfter');
  assert.equal(running, false);
  await dom.click(en['setup.next']);
  await expectEnglish('h2', 'setup.finish');
  await expectEnglish('p', 'setup.botWarning');
  dom.control('select').value = 'keep';
  await dom.click(en['setup.finishAction']);
  await expectEnglish('p', 'engine.restarted');
  assert.equal(running, true);
  assert.deepEqual(loadedOwners, ['1234567']);
  assert.deepEqual(bridgeOwners, ['1234567']);
  assert.deepEqual(menuChoices, [false]);
  assert.equal((await api(client, 'GET', '/session')).locale, 'en');
  assert.equal((await dom.waitFor('a', en['nav.telegram'])).attrs.href, '#telegram');

  const agyLink = await dom.waitFor('a', en['nav.agy']);
  assert.equal(agyLink.attrs.href, '#agy');
  assert.equal(agyLink.hidden, false);

  const originalTokenFile = bytes(path.join(f.root, '.env'));
  const validationCalls = f.telegramCalls.length;
  dom.go('telegram');
  await expectEnglish('h1', 'nav.telegram');
  const header = dom.document.querySelector('#header');
  assert.ok(header.querySelector('[href="#telegram"]'));
  assert.equal(header.querySelector('[href="#setup"]'), undefined);
  const owner = dom.control('input');
  assert.equal(owner.value, '1234567');
  await api(client, 'PUT', '/telegram', { ownerId: '-123' }, 422);
  owner.value = '7890123';
  await dom.submit();
  await expectEnglish('p', 'setup.telegramOwnerSaved');
  assert.equal(bytes(path.join(f.root, '.env')), originalTokenFile);
  assert.equal(f.telegramCalls.length, validationCalls);
  assert.deepEqual(store.read().privateUserIds, ['7890123']);
  dom.go('status');
  await expectEnglish('h1', 'nav.status');
  await dom.click(en['engine.restart']);
  await dom.click(en['engine.confirm']);
  await expectEnglish('p', 'engine.restarted');
  assert.deepEqual(loadedOwners, ['1234567', '7890123']);
  assert.deepEqual(bridgeOwners, loadedOwners);

  dom.go('agy');
  await expectEnglish('p', 'agy.engineUnavailable');
  ready = true;
  await dom.click(en['app.reload']);
  await expectEnglish('p', 'agy.poolDisabled');
  store.update(config => { config.agyMain = { enabled: true, accounts: { enabled: false } }; });
  await dom.click(en['app.reload']);
  await expectEnglish('p', 'agy.poolDisabled');
  store.update(config => { delete config.agyMain; });
  const overlay = { AGENT_AGY_ENROLLMENT: '1' };
  const control = path.join(f.root, 'control.sock');
  assert.equal(seed(f.root, control, overlay), true);
  assert.deepEqual(store.read().agyMain, { enabled: true, scope: [], accounts: { enabled: true, pool: [] } });
  await engine.restart();
  ready = true;
  await dom.click(en['app.reload']);
  await expectEnglish('p', 'agy.empty');
  await dom.click(en['agy.add']);
  const link = await dom.waitFor('a', en['agy.login']);
  await expectEnglish('p', 'agy.state.awaiting-code');
  assert.equal(link.href, loginUrl);
  dom.control('input').value = authCode;
  await dom.submit();
  await dom.waitFor('p', en['agy.reason.pool-write-failed']);
  assert.deepEqual(store.read().agyMain.accounts.pool, []);
  assert.equal(imported, true);
  writable = true;
  await dom.click(en['agy.add']);
  await expectEnglish('p', 'agy.state.done');
  await dom.waitFor('strong', 'acct1');
  assert(!dom.main.textContent.includes(label));
  assert.deepEqual(store.read().agyMain.accounts.pool, [{ id: 'acct1', label }]);
  assert.equal((await api(client, 'GET', '/session')).setupComplete, true);
  assert.equal(seed(f.root, control, overlay), true);
  assert.deepEqual(store.read().agyMain.accounts.pool, [{ id: 'acct1', label }]);
  assert(!JSON.stringify([f.log, f.logError, client.output]).includes(authCode));
  assert(!JSON.stringify([f.log, f.logError, client.output]).includes(code));

  dom.go('status');
  await expectEnglish('p', 'memory.exampleReadOnly');
  await dom.click(en['auth.logout']);
  await expectEnglish('h1', 'auth.login');
  const language = dom.control('select');
  language.value = 'zh-CN';
  await language.listeners.change();
  await dom.waitFor('h1', '登录');
  assert.equal(dom.document.documentElement.lang, 'zh-CN');
  const chinese = dom.control('select');
  chinese.value = 'en';
  await chinese.listeners.change();
  await expectEnglish('h1', 'auth.login');
  assert.equal((await api(client, 'GET', '/session')).locale, 'en');
});

test('两语 AGY 号池写入失败页保留添加账号入口并说明续接', async t => {
  const { enrollmentContent } = await import('../../../services/console/web/components/agy-enrollment.js');
  const { createTranslator } = await import('../../../services/console/web/i18n.js');
  const zh = require('../../../services/console/web/i18n/zh-CN.json');
  for (const [locale, strings, message, action] of [
    ['zh-CN', zh, /已收录的账号可以续接.*写入 config\.json.*添加账号/u, '添加账号'],
    ['en', en, /credentials were imported.*write access to config\.json.*Add an account/u, 'Add an account'],
  ]) {
    await t.test(locale, async sub => {
      const dom = installConsoleDom(sub);
      const lifetime = new AbortController();
      sub.after(() => lifetime.abort());
      dom.main.append(enrollmentContent({ t: createTranslator(strings), locale }, {
        signal: lifetime.signal, overview: {
          available: true, enrollment: { id: 'enrollment-fixture', state: 'failed', error: { reason: 'pool-write-failed' } },
        },
      }));
      assert.match(dom.main.textContent, message);
      const start = await dom.waitFor('button', action);
      assert.equal(start.hidden, false);
      assert.equal(start.disabled, false);
    });
  }
});

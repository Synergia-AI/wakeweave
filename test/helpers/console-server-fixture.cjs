// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createConsoleServer } = require('../../services/console/server/index.cjs');
const { createEngineControl } = require('../../services/console/server/engine.cjs');
const { createPersonas } = require('../../services/console/server/persona.cjs');
const { createTelegramPort } = require('../../services/console/server/telegram.cjs');
const { createStationLibrary, createChainSettings } = require('./console-memory-ports.cjs');

const project = path.resolve(__dirname, '../..');
const exampleNames = require('../../persona/example/names.js');
const password = 'test-console-long-password';
const newPassword = 'test-console-new-password';
const fakeToken = '123456:demo-CONSOLE-bot-token';
const firstKey = 'fake-CONSOLE-station-alpha-key';
const secondKey = 'fake-CONSOLE-station-bravo-key';
const badKey = 'fake-CONSOLE-station-echo-key';
const loopback = process.env.CONSOLE_TEST_HTTP === '1';

function bytes(file) { return fs.readFileSync(file, 'utf8'); }
function json(file) { return JSON.parse(bytes(file)); }
function mode(file) { return fs.statSync(file).mode & 0o777; }

function fixture(t, { seed, liveWeb = false } = {}) {
  const container = fs.mkdtempSync(path.join(os.tmpdir(), 'console-test-'));
  t.after(() => fs.rmSync(container, { recursive: true, force: true }));
  const root = path.join(container, 'runtime');
  const code = path.join(container, 'checkout');
  const selectionFile = path.join(code, 'deploy/local/selection.json');
  const web = path.join(code, 'services/console/web');
  fs.mkdirSync(root);
  fs.mkdirSync(path.dirname(selectionFile), { recursive: true });
  fs.mkdirSync(web, { recursive: true });
  fs.writeFileSync(path.join(web, 'index.html'), '<main>test console</main>');
  fs.writeFileSync(path.join(container, 'outside'), 'outside web root');
  fs.symlinkSync(path.join(container, 'outside'), path.join(web, 'outside.txt'));
  fs.symlinkSync('..', path.join(web, 'parent'));
  fs.writeFileSync(selectionFile, '{"deployProfile":"example","keep":true}\n');
  fs.cpSync(path.join(project, 'persona/example'), path.join(code, 'persona/example'), { recursive: true });
  for (const file of ['apps/shared/deployment-selection.js', 'core/config/deploy-root.js',
    'core/config/deployment-environment.cjs', 'core/config/deployment-environment-aliases.cjs']) {
    const destination = path.join(code, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(project, file), destination);
  }
  if (seed) seed(root);
  else {
    fs.writeFileSync(path.join(root, '.env'), 'WORKDIR=/example/work\nKEEP=original\n');
    fs.writeFileSync(path.join(root, 'config.json'), '{"allowedGroups":{},"keep":{"a":1}}\n');
  }
  const personas = createPersonas({ root, codeRoot: code, exampleNames, selectionFile,
    readNames: directory => require(path.join(directory, 'index.js')).personaPack.section('names') });
  const log = [];
  const logError = [];
  let time = Date.now();
  const now = () => time;
  const telegramCalls = [];
  const telegram = createTelegramPort({ baseUrl: 'https://fake-telegram.example.invalid', async fetchImpl(url, options) {
    telegramCalls.push({ url: String(url), redirect: options.redirect });
    if (url.pathname !== `/bot${fakeToken}/getMe`) throw new Error(String(url));
    return { ok: true, json: async () => ({ ok: true,
      result: { id: 123456, username: 'example_console_bot', token: fakeToken } }) };
  } });
  const stations = createStationLibrary({
    env: {},
    now: () => new Date(now()),
    verifier: { async verify({ baseUrl, apiKey, probeModel, signal }) {
      assert.ok(signal instanceof AbortSignal);
      const models = apiKey === badKey ? [`echo ${apiKey}`] : ['m-main', 'm-back'];
      const needsProbe = baseUrl.includes('probe.example.invalid') && !probeModel;
      return needsProbe
        ? { ok: false, method: null, models: [], at: new Date(now()).toISOString(), error: { kind: 'needs_probe_model' } }
        : { ok: true, method: probeModel ? 'tiny-request' : 'models', models,
          at: new Date(now()).toISOString(), error: null };
    } },
  });
  const chains = createChainSettings({ library: stations });
  function server(options = {}) {
    return createConsoleServer({ root, webRoot: liveWeb ? path.join(project, 'services/console/web') : web,
      personas, telegram, stations, chains,
      engine: createEngineControl(), now, log: message => log.push(message), logError: message => logError.push(message), ...options });
  }
  const codeFile = path.join(root, 'console/setup-code');
  return { container, root, code, selectionFile, server, log, logError, stations, chains, codeFile, telegramCalls, now,
    advance: milliseconds => { time += milliseconds; } };
}

async function api(client, method, route, payload, status = 200) {
  const response = await client.send(method, route, { body: payload });
  assert.equal(response.status, status, response.text);
  return response.body;
}

async function authenticate(client, code) {
  const before = await api(client, 'GET', '/session');
  assert.equal(before.authenticated, false);
  assert.equal(before.sessionType, 'guest');
  assert.equal(typeof before.csrfToken, 'string');
  await api(client, 'POST', '/setup/claim', { code });
  const claimed = await api(client, 'GET', '/session');
  assert.equal(claimed.authenticated, false);
  assert.equal(claimed.sessionType, 'claim');
  await api(client, 'POST', '/auth/password', { password });
  const admin = await api(client, 'GET', '/session');
  assert.equal(admin.authenticated, true);
  assert.equal(admin.sessionType, 'admin');
}

module.exports = { fixture, api, authenticate, bytes, json, mode, project, exampleNames,
  password, newPassword, fakeToken, firstKey, secondKey, badKey, loopback };

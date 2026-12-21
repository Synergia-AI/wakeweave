// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { modelPeer, telegramPeer } = require('../../../apps/scripts/fixtures/console-e2e-peers.cjs');
const { fixtureCredential } = require('../../../apps/scripts/fixtures/openai-model-api.cjs');
const { consoleClient, stagePublicTree } = require('../../../apps/scripts/console/e2e-local.cjs');

test('端到端假站和 Bot API 复用夹具，保留编号和确认游标', async () => {
  const model = modelPeer('合成回复。');
  const authorization = 'Bearer ' + fixtureCredential;
  const [, models] = model.response({ method: 'GET', url: '/models/v1/models', authorization });
  assert.equal(JSON.parse(models).data[0].id, 'model-one');
  assert.equal(model.response({ method: 'GET', url: '/models/v1/models', authorization: 'fake' })[0], 401);
  const body = JSON.stringify({ model: 'model-one', messages: [{ role: 'user', content: '合成消息。' }] });
  const [, completion] = model.response({ method: 'POST', url: '/models/v1/chat/completions', authorization, body });
  assert.equal(JSON.parse(completion).choices[0].message.content, '合成回复。');
  assert.deepEqual(model.requests, [JSON.parse(body)]);

  const token = ['9001', 'offline-bot-test'].join(':');
  const tg = telegramPeer(token);
  async function request(command, args, method = 'POST') {
    const [status, bytes] = await tg.response({ method, url: `/bot${token}/${command}`,
      body: args && JSON.stringify(args) });
    assert.equal(status, 200);
    return JSON.parse(bytes).result;
  }
  assert.equal((await request('getMe', undefined, 'GET')).username, 'sample_bot');
  assert.deepEqual(await request('getUpdates', { offset: 0, timeout: 0 }), []);
  tg.deliver(321789, '合成消息。');
  const [update] = await request('getUpdates', { offset: 0, timeout: 30 });
  assert.equal(update.message.from.id, 321789);
  assert.equal(update.message.chat.type, 'private');
  assert.deepEqual(await request('getUpdates', { offset: update.update_id + 1, timeout: 0 }), []);
  await request('sendMessage', { chat_id: update.message.chat.id, text: '合成回复。' });
  assert.deepEqual(tg.messages, [{ chat_id: 321789, text: '合成回复。' }]);
});

test('端到端控制台客户端回传 Cookie、CSRF 并检查响应回显', async t => {
  const seen = [];
  const secret = 'fixture-secret-value';
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    seen.push(options.headers);
    if (seen.length === 1) return Response.json({ csrfToken: 'client-token' }, {
      headers: { 'Set-Cookie': 'console_session=guest; Path=/; HttpOnly' },
    });
    if (seen.length === 2) return Response.json({});
    return Response.json({ unexpected: secret });
  });
  const client = consoleClient('http://127.0.0.1:8787', [secret]);
  await client('GET', '/session');
  await client('POST', '/setup/claim', { code: 'one-use' });
  assert.equal(seen[1].cookie, 'console_session=guest');
  assert.equal(seen[1]['X-Console-CSRF'], 'client-token');
  await assert.rejects(client('GET', '/session'), /回显/u);
});

test('端到端脚本在独立目录装配公开快照及必要伴随文件', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-e2e-stage-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const checkout = path.join(directory, 'checkout');
  stagePublicTree(checkout);
  for (const relative of ['agent-engine.js', 'bridge.js', 'services/coord/deploy-profile.cjs',
    'services/console/web/index.html', 'public-export.lock.json']) {
    assert(fs.statSync(path.join(checkout, relative)).isFile(), relative);
  }
});

// 向导给后台链选线路库站点，只有启用了线路库后台站的部署档案才放行（示例档案启用，公开套件每次都跑）。
// 维护套件装的是不启用控制台的私有档案，后台链固定走内置站，这里按档案跳过，不改校验规则。
const wizardProfile = require('../../../core/contracts/deploy-profile.js').installedDeployProfile();
const wizardSkip = wizardProfile && wizardProfile.stationLibrary?.background !== true
  ? '当前部署档案不启用线路库后台站，向导端到端由示例档案下的公开套件验证' : false;

test('端到端向导使用真实控制台处理器、线路库与三链持久化', { skip: wizardSkip }, async t => {
  const { codeRoot } = require('../../../core/config/deploy-root.js');
  const { createConsoleServer } = require('../../../services/console/server/index.cjs');
  const { readNames } = require('../../../apps/console/index.cjs');
  const { createPersonas } = require('../../../services/console/server/persona.cjs');
  const { createTelegramPort } = require('../../../services/console/server/telegram.cjs');
  const { createStationLibrary } = require('../../../providers/routing/station-library/index.js');
  const { createChainSettings } = require('../../../core/config/chain-settings.js');
  const { createConsoleClient } = require('../../helpers/console-http.cjs');
  const { runWizard, botToken } = require('../../../apps/scripts/console/e2e-local.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-e2e-wizard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = codeRoot();
  const selectionFile = path.join(root, 'selection.json');
  const exampleNames = require('../../../persona/example/names.js');
  const model = modelPeer('合成回复。');
  const telegramPeerFixture = telegramPeer(botToken);
  const modelUrl = 'https://model.fixture.invalid';
  const telegramUrl = 'http://127.0.0.1:19002';
  t.mock.method(globalThis, 'fetch', async (resource, options = {}) => {
    const url = new URL(resource);
    const method = options.method ?? 'GET';
    if (url.origin === modelUrl) {
      const [status, payload] = model.response({
        method, url: url.pathname, authorization: options.headers.Authorization, body: options.body,
      });
      return new Response(payload, { status });
    }
    assert.equal(url.origin, telegramUrl);
    const [status, payload] = await telegramPeerFixture.response({ method, url: url.pathname });
    return new Response(payload, { status });
  });
  const telegram = createTelegramPort({ baseUrl: telegramUrl });
  const stations = createStationLibrary({ root });
  const chains = createChainSettings({ root, library: stations });
  const personas = createPersonas({ root, codeRoot: project, selectionFile, exampleNames, readNames });
  const engine = { restart: async () => ({ restarted: true }) };
  const client = await createConsoleClient(t, createConsoleServer({ root,
    webRoot: path.join(project, 'services/console/web'), telegram, stations, chains, personas, engine,
    log() {}, logError: message => { throw Error(message); } }));
  const api = async (method, route, body) => {
    const response = await client.send(method, route, { body });
    assert.equal(response.status, 200, response.text);
    return response.body;
  };
  const secrets = [botToken, fixtureCredential];
  const tier = await runWizard({ api, step: (_name, operation) => operation(), root, modelUrl, secretValues: secrets });
  const config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
  assert.deepEqual(config.privateUserIds, ['321789']);
  assert.equal(config.privateModelChain[0], tier.station + ':' + tier.model);
  assert.match(fs.readFileSync(selectionFile, 'utf8'), /offline-demo/u);
  for (const { text } of client.output) {
    assert(secrets.every(secret => !text.includes(secret)), '响应含有夹具凭据');
  }
});

test('回环验收先核对积压，等收信后再发送独特消息并核对第二次回复', async () => {
  const { verifyPrivateTurns, turnReply } = require('../../../apps/scripts/console/e2e-local.cjs');
  const model = modelPeer(turnReply);
  const events = [];
  const telegram = { messages: [], deliver(id, text) {
    events.push(text);
    const body = JSON.stringify({ model: 'demo', messages: [{ role: 'system', content: '测试人类' },
      { role: 'user', content: text }] });
    const [, data] = model.response({ method: 'POST', url: '/models/v1/chat/completions',
      authorization: 'Bearer ' + fixtureCredential, body });
    this.messages.push({ chat_id: id, text: JSON.parse(data).choices[0].message.content });
  } };
  await verifyPrivateTurns({ model, telegram, tier: { model: 'demo' },
    waitFor: async check => assert.ok(check()), step: async (_, run) => run(),
    startBridge: async () => events.push('收信确认') });
  assert.equal(events.length, 3);
  assert.equal(events[1], '收信确认');
  assert.notEqual(events[0], events[2]);
  assert.notEqual(telegram.messages[0].text, telegram.messages[1].text);
});

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { codeRoot } = require('../../../../core/config/deploy-root.js');
const auth = require('../../../fixtures/memory-context.cjs');

async function checkWritersAndRecall() {
  const root = process.env.AGENT_DEPLOY_ROOT;
  require('../../../../apps/shared/install-agent-deploy-profile.js');
  require('../../../../apps/shared/install-agent-persona-pack.js');
  const { createOpenRouterBackend } = require('../../../../apps/engine/engine-openrouter-backend.js');
  const { importConnection } = require('../../../../apps/scripts/memory/connect-memory.cjs');
  const { createConfigJsonStore } = require('../../../../core/config/config-json-store.js');
  const { runtimeName } = require('../../../../core/contracts/runtime-identity.cjs');
  const { hubFetch } = require('../../../../memory/recall/hub-memory-transport.js');
  const { createMemoryBackendStatus } = require('../../../../services/console/server/memory-status.cjs');
  const configFile = path.join(root, 'config.json');
  const configStore = createConfigJsonStore(configFile);
  fs.writeFileSync(configFile, JSON.stringify({
    privateUserIds: ['7'], privateStreaming: false, semanticMemoryMode: 'shadow',
  }) + '\n', { mode: 0o600 });

  const hub = [];
  const messages = [];
  globalThis.fetch = async (url, options) => {
    if (url === 'https://unpaired.invalid/api/status') {
      assert.equal(options.headers.Authorization, undefined);
      return Response.json({});
    }
    if (url.startsWith('http://memory:8430/')) {
      hub.push({ url, ...options });
      if (options.method === 'POST') return Response.json({ memory_id: 12 }, { status: 201 });
      return Response.json({ items: [{ pool: 'memory', id: 12, content_preview: '合成记忆服务灯塔' }], trace_id: 19 });
    }
    assert.equal(url, 'https://model.invalid/v1/chat/completions');
    messages.push(JSON.parse(options.body).messages[0].content);
    return Response.json({ choices: [{ message: { content: '收到样本。' }, finish_reason: 'stop' }] });
  };
  const createBackend = () => createOpenRouterBackend({
    config: configStore.read(), env: { NEWAPI_URL: 'https://model.invalid', NEWAPI_KEY: 'sample-key' },
    files: { historyFile: path.join(root, 'history.json'), circuitFile: path.join(root, 'circuit.json'),
      usageLogFile: path.join(root, 'usage.jsonl') },
    memoryRuntimeRole: 'chat', memoryJobs: { enqueue: () => ({ jobId: 'sample-job' }) },
    log() {}, notify() {},
  });
  const request = { source: 'telegram', trustZone: 'dm', chatId: '7', senderId: '7', causalIds: ['1'] };
  const parts = [{ type: 'text', text: '还记得合成灯塔吗？' }];
  const local = createBackend();
  try {
    const memory = path.join(root, 'memory');
    const { card } = local.memoryCards.store.appendCard({
      cardType: 'day', period: { key: '2026-09-07', startAt: '2026-09-07T06:00:00Z', endAt: '2026-09-08T06:00:00Z' },
      content: '合成灯塔照亮白色船帆。', sourceIds: ['sample-source'],
    });
    local.memoryCards.store.appendCard({
      cardType: 'week', period: { key: '2026-09-07', startAt: '2026-09-07T06:00:00Z', endAt: '2026-09-14T06:00:00Z' },
      content: '合成周卡中的航迹。', sourceIds: [card.id],
    });
    local.history._appendFoldDiary('合成灯塔的折叠记录。', 1);
    const semantic = local.semanticMemory.store;
    semantic.commitPacket({ transactionId: 'sample-txn', packetId: 'sample-packet',
      packetManifest: { source: 'sample' }, claims: [{ claimId: 'sample-claim' }],
      events: [{ eventId: 'sample-event' }], reviewRecord: { reviewId: 'sample-review' } });
    semantic.appendProjections([{ projectionId: 'sample-projection' }]);
    local.memoryCards.compile();

    for (const directory of ['folds', 'cards', 'semantic']) {
      assert.ok(fs.statSync(path.join(memory, directory)).isDirectory(), directory);
    }
    const fold = fs.readdirSync(path.join(memory, 'folds')).find(name => /^\d{4}-\d\d-\d\d\.md$/u.test(name));
    assert.match(fs.readFileSync(path.join(memory, 'folds', fold), 'utf8'), /合成灯塔的折叠记录/u);
    for (const file of ['cards/cards.jsonl', 'cards/compile-manifests.jsonl',
      'cards/day-cards/2026/2026-09-07.md', 'cards/week-cards/2026/2026-09-07--2026-09-13.md',
      'semantic/manifest.json', 'semantic/cursor.json', 'semantic/entities.json',
      'semantic/claims.jsonl', 'semantic/events.jsonl', 'semantic/packets.jsonl',
      'semantic/packet-reviews.jsonl', 'semantic/projections.jsonl']) {
      assert.ok(fs.statSync(path.join(memory, file)).size > 0, file);
    }
    assert.ok(!local.toolsByName.has('hub_remember'));
    assert.equal(await local.ask(parts, null, request), '收到样本。');
    assert.match(messages[0], /【本地记忆·检索摘录】/u);
    assert.match(messages[0], /合成灯塔照亮白色船帆/u);
    assert.equal(hub.length, 0);
    const group = await local.localRecall.contribute({ context: { trustZone: 'family_group', hubContext: 'group:telegram:-1' },
      recallText: parts[0].text, ownerIds: new Set(['7']), log() {} });
    assert.deepEqual(group, { block: '', receipt: null });
  } finally {
    local.close();
  }

  const before = fs.readFileSync(configFile, 'utf8');
  for (const fragment of [{ memoryHubBase: 'http://sample-user:sample-key@memory:8430' },
    { memoryHubBase: 'http://memory:8430', backendMode: 'agy' },
    { ...auth.fragment, memoryHubServiceToken: `${'a'.repeat(63)}\n` }]) {
    assert.throws(() => importConnection(fragment, configStore));
    assert.equal(fs.readFileSync(configFile, 'utf8'), before);
  }
  assert.deepEqual(importConnection({ memoryHubBase: auth.fragment.memoryHubBase }, configStore), { needsPairing: true });
  fs.chmodSync(configFile, 0o644);
  assert.deepEqual(importConnection(auth.fragment, configStore), { needsPairing: false });
  assert.equal(fs.statSync(configFile).mode & 0o777, 0o600);
  assert.deepEqual(configStore.read().privateUserIds, ['7']);
  const remote = createBackend();
  const groupRequest = auth.requests.find(entry => entry.name === 'enabled_group');
  const authorization = groupRequest.headers.Authorization;
  try {
    assert.equal(remote.localRecall, null);
    assert.equal(await remote.ask(parts, null, { ...request, causalIds: ['2'] }), '收到样本。');
    assert.match(messages[1], /合成记忆服务灯塔/u);
    assert.doesNotMatch(messages[1], /【本地记忆·检索摘录】/u);
    await remote.drain();
    const receipts = hub.filter(call => call.url.endsWith('/api/recall-traces/19/receipts'));
    assert.deepEqual(receipts.map(({ body }) => body), ['adapter_rendered', 'provider_submitted'].map(stage =>
      JSON.stringify({ adapter: runtimeName('recallAdapter'), stage, refs: [{ pool: 'memory', id: 12 }],
        roles: ['dynamic_recall'] })));
    const result = await remote.toolsByName.get('hub_remember')
      .execute({ content: '2026-09-07 合成角色保存了一条事实。' }, { hubContext: 'dm' });
    assert.match(result.result, /记忆 #12/u);
    assert.equal(hub.at(-1).url, 'http://memory:8430/api/memories');
    assert.ok(hub.some(call => call.url.includes('/api/search?')));
    for (const { url, headers } of hub) {
      assert.equal(headers['X-Hub-Principal'], 'engine');
      assert.equal(headers['X-Hub-Context'], url.endsWith('/receipts') ? undefined : 'dm');
      assert.equal(headers.Authorization, authorization);
    }
    await hubFetch('GET', auth.fragment.memoryHubBase, '/api/status', { context: groupRequest.context, timeoutMs: 1000 });
    assert.equal(hub.at(-1).headers['X-Hub-Context'], groupRequest.headers['X-Hub-Context']);
    assert.equal(hub.at(-1).headers.Authorization, authorization);
    assert.equal(hub.at(-1).redirect, 'error');
    assert.equal((await hubFetch('GET', 'https://unpaired.invalid', '/api/status', { timeoutMs: 1000 })).status, 200);
    const status = createMemoryBackendStatus({ root, fetchImpl: globalThis.fetch });
    assert.equal((await status()).connection, 'connected');
    assert.ok(hub.slice(-2).every(call => call.headers.Authorization === authorization));
  } finally {
    remote.close();
  }
  importConnection({ memoryHub: false }, configStore);
  assert.equal(configStore.read().memoryHubBase, 'http://memory:8430');
  assert.equal(Object.hasOwn(configStore.read(), 'memoryHubServiceToken'), false);
  const hubCalls = hub.length;
  const disconnected = createBackend();
  try {
    assert.ok(disconnected.localRecall);
    assert.ok(!disconnected.toolsByName.has('hub_remember'));
    assert.equal(await disconnected.ask(parts, null, { ...request, causalIds: ['3'] }), '收到样本。');
    await disconnected.drain();
    assert.match(messages[2], /合成灯塔照亮白色船帆/u);
    assert.equal(hub.length, hubCalls);
  } finally {
    disconnected.close();
  }

  // 以前显式指定过的目录继续用原档案的日卡命名。
  const { requirePersonaSection } = require('../../../../core/contracts/persona-pack.js');
  const { createProductionMemoryPolicy } = require('../../../../core/config/production-memory-policy.js');
  const prior = createProductionMemoryPolicy(requirePersonaSection('names'));
  const directory = path.join(root, 'previous-cards');
  fs.mkdirSync(path.join(directory, prior.files.dayDirectory), { recursive: true });
  configStore.update(config => { config.memoryCardDir = directory; });
  const existing = createBackend();
  try {
    assert.equal(existing.memoryCards.store.directory, directory);
    assert.equal(existing.memoryCards.memoryPolicy.files.dayDirectory, prior.files.dayDirectory);
    assert.ok(existing.localRecall);
  } finally {
    existing.close();
  }
}

if (process.argv[2] === '--fixture') {
  checkWritersAndRecall().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
} else {
  test('公开示例真实写出只读视图目录，安装片段切换召回和写记忆', t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-contract-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const result = spawnSync(process.execPath, [__filename, '--fixture'], {
      cwd: codeRoot(), encoding: 'utf8', timeout: 15_000,
      env: { HOME: directory, TMPDIR: directory, OPENSSL_CONF: '/dev/null', AGENT_DEPLOY_ROOT: directory,
        AGENT_DEPLOY_PROFILE: 'example', AGENT_PERSONA_PACK: 'example' },
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
  });
}

test('导入器保留现有配对并用非零退出阻止继续，未配对时仍接受旧片段', t => {
  const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'connection-cli-'));
  t.after(() => temp.remove());
  const config = path.join(temp.path, 'config.json');
  fs.writeFileSync(config, '{}');
  const run = input => spawnSync(process.execPath, [path.join(codeRoot(), 'apps/scripts/memory/connect-memory.cjs')], {
    input, encoding: 'utf8', env: { ...process.env, AGENT_DEPLOY_ROOT: temp.path },
  });
  const success = '已更新记忆后端设置。请按部署方式重启引擎。\n' +
    'Memory backend settings updated. Restart the engine using your normal deployment procedure.\n';
  const current = run(JSON.stringify(auth.fragment));
  assert.equal(current.status, 0);
  assert.equal(current.stdout, success);
  assert.equal(current.stderr, '');
  assert.equal(JSON.parse(fs.readFileSync(config, 'utf8')).memoryHubServiceToken, auth.fragment.memoryHubServiceToken);
  const original = fs.readFileSync(config);
  const legacyInput = JSON.stringify({ memoryHubBase: 'http://old-memory.invalid' });
  const refused = run(legacyInput);
  assert.equal(refused.status, 2);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /未应用旧版接入片段.*保留现有配对/u);
  assert.match(refused.stderr, /Legacy fragment not applied\. The existing pairing was kept\./u);
  assert.deepEqual(fs.readFileSync(config), original);
  fs.writeFileSync(config, '{}\n');
  const legacy = run(legacyInput);
  assert.equal(legacy.status, 0);
  assert.equal(legacy.stdout, success);
  assert.equal(legacy.stderr, '旧版接入片段缺少机器凭据。请核对服务的鉴权要求。\n' +
    'The legacy fragment has no machine credential. Check the authentication requirements of your service.\n');
  assert.deepEqual(JSON.parse(fs.readFileSync(config, 'utf8')), {
    memoryHub: true, memoryHubBase: 'http://old-memory.invalid',
  });
  const invalid = run(`{${auth.fragment.memoryHubServiceToken}`);
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, '');
  assert.equal(invalid.stderr, '无法更新记忆配置。请检查标准输入中的接入片段与部署根 config.json 的读写权限。\n' +
    'Could not update memory settings. Check the fragment on standard input and read/write permissions for config.json in the deployment directory.\n');
});

async function recallPair() {
  const assert = require('node:assert/strict');
  require('../../../../apps/shared/install-agent-deploy-profile.js');
  require('../../../../apps/shared/install-agent-persona-pack.js');
  const { recallFromHubResult, submitRecallReceipt } = require('../../../../memory/recall/hub-memory.js');
  const { fragment, service_contexts: [group] } = require('../../../fixtures/memory-context.cjs');
  const calls = [];
  const logs = [];
  const log = line => logs.push(line);
  const base = fragment.memoryHubBase;
  globalThis.fetch = async (url, { headers, body }) => {
    const context = headers['X-Hub-Context'];
    if (url.includes('/api/search')) {
      const mode = new URL(url).searchParams.get('mode');
      calls.push([context, mode, headers['X-Hub-Recall-Adapter']]);
      const items = mode === 'fts' ? [] : [{ pool: 'memory', id: 8, content_preview: '航标' }];
      return Response.json({ items, trace_id: mode === 'fts' ? 1 : 2 },
        { headers: { 'X-Hub-Effective-Context': context } });
    }
    const { adapter, stage } = JSON.parse(body);
    calls.push([url, stage, adapter]);
    return adapter === 'agent_bridge' ? Response.json({}, { status: 201 })
      : Response.json({ error: { code: 'invalid_receipt_stage' } }, { status: 422 });
  };
  const accepted = [];
  for (const context of ['dm', group]) {
    const { receipt } = await recallFromHubResult('还记得上次一起去哪里吗？', { context, base, log });
    for (const stage of ['adapter_rendered', 'provider_submitted']) {
      accepted.push(await submitRecallReceipt(receipt, stage, { log }));
    }
  }
  const expected = process.env.EXPECTED;
  const endpoint = base + '/api/recall-traces/2/receipts';
  assert.deepEqual(calls, ['dm', group].flatMap(context => [
    [context, 'fts', expected], [context, 'both', expected],
    [endpoint, 'adapter_rendered', expected], [endpoint, 'provider_submitted', expected],
  ]));
  assert.deepEqual(accepted, Array(4).fill(expected === 'agent_bridge'));
  assert.equal(logs.filter(line => line.includes('memoryHubRecallAdapter')).length,
    expected === 'agent_bridge' ? 0 : 1);
}

async function recoverWrite() {
  const assert = require('node:assert/strict');
  require('../../../../apps/shared/install-agent-deploy-profile.js');
  require('../../../../apps/shared/install-agent-persona-pack.js');
  const { buildHubRememberTool } = require('../../../../memory/recall/hub-memory.js');
  const { recallAdapterFor } = require('../../../../memory/recall/hub-memory-transport.js');
  const { fragment, service_contexts: [group] } = require('../../../fixtures/memory-context.cjs');
  const base = fragment.memoryHubBase;
  assert.equal(recallAdapterFor(base), process.env.EXPECTED);
  const calls = [];
  globalThis.fetch = async (url, { method, headers, body }) => {
    calls.push({ url, method, headers, body });
    if (calls.length === 1) return Response.json({
      outcome: 'pending_reconciliation', manual_review: false,
    }, { status: 202, headers: { 'X-Hub-Effective-Context': group } });
    return Response.json({ outcome: 'recovered', memory_id: 3 }, {
      headers: calls.length === 2 ? { 'X-Hub-Effective-Context': group } : {},
    });
  };
  const tool = buildHubRememberTool({ base, log() {} });
  const write = () => tool.execute({ content: '合成航标' }, { hubContext: group });
  assert.match((await write()).error, /待核对.*HTTP 202/);
  assert.equal(calls.length, 1);
  assert.deepEqual(await write(), { writeOutcome: 'stored', result: '已记住，记忆 #3。（提醒：已补登记，请核对索引）' });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], calls[0]);
  assert.equal(calls[0].url, base + '/api/memories');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].headers['X-Hub-Context'], group);
  assert.equal(calls[0].headers['X-Hub-Recall-Adapter'], undefined);
  assert.match((await write()).error, /未确认群场景/);
  assert.equal(calls.length, 3);
}

for (const legacy of [true, false]) {
  function runPaired(t, scenario) {
    const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'paired-recall-'));
    t.after(() => temp.remove());
    const config = { ...auth.fragment, memoryHub: true };
    if (legacy) config.memoryHubRecallAdapter = 'agent_bridge';
    fs.writeFileSync(path.join(temp.path, 'config.json'), JSON.stringify(config), { mode: 0o600 });
    const result = spawnSync(process.execPath, ['-'], {
      input: `(${scenario.toString()})();`, cwd: __dirname, encoding: 'utf8',
      env: { HOME: temp.path, TMPDIR: temp.path, OPENSSL_CONF: '/dev/null', AGENT_DEPLOY_ROOT: temp.path,
        AGENT_DEPLOY_PROFILE: 'example', AGENT_PERSONA_PACK: 'example',
        EXPECTED: legacy ? 'agent_bridge' : 'engine_bridge' },
    });
    assert.equal(result.status, 0, result.stderr);
  }
  test(legacy ? '旧服务的两次查询和两阶段回执沿用原适配器' : '默认服务遇适配器拒绝只提示一次且不重发',
    t => runPaired(t, recallPair));
  test(`X9 ${legacy ? '显式 agent_bridge' : '默认配置'} 下群写入补登记须确认群场景`,
    t => runPaired(t, recoverWrite));
}

test('旧适配器只随同一配对保留，停用或换服务后恢复默认', () => {
  const { importConnection } = require('../../../../apps/scripts/memory/connect-memory.cjs');
  for (const next of [{ memoryHub: false }, { ...auth.fragment, memoryHubServiceToken: 'b'.repeat(64) }]) {
    const config = { ...auth.fragment, memoryHubRecallAdapter: 'agent_bridge' };
    const store = { update: change => change(config) };
    importConnection(auth.fragment, store);
    assert.equal(config.memoryHubRecallAdapter, 'agent_bridge');
    importConnection(next, store);
    assert.ok(!Object.hasOwn(config, 'memoryHubRecallAdapter'));
  }
});

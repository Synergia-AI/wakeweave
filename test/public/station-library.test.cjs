// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { installDeployProfile } = require('../../core/contracts/deploy-profile.js');
const { deployProfile } = require('../../deploy/profiles/example/index.cjs');
installDeployProfile(deployProfile);
const { createStationLibrary } = require('../../providers/routing/station-library/index.js');
const { createChainSettings } = require('../../core/config/chain-settings.js');
const { resolveProviderConfiguration } = require('../../providers/routing/engine-provider-registry.js');
const { backgroundChainTiers } = require('../../providers/routing/background-stations.js');
const { readProviderTopology } = require('../../providers/routing/provider-configuration.js');
const { resolveCrossStation, resolveFoldCandidate } = require('../../providers/routing/provider-route-selection.js');

require('../contracts/station-library.contract.cjs')(createStationLibrary);
require('../contracts/chain-settings.contract.cjs')(createChainSettings);

const fakeKey = 'offline-credential-fixture-value-8529';
const verifier = {
  async verify() {
    return { ok: true, method: 'models', models: ['example-chat', 'example-fast', 'example-fold'] };
  },
};

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'library-release-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('配置实写后由引擎与后台工作进程的现有读法读回三条链', async (t) => {
  const root = fixture(t);
  const file = path.join(root, 'config.json');
  fs.writeFileSync(file, '{"modelChain":["old","stale"],"modelPresets":{"keep":{"custom":true}},"untouched":{"list":[2,1]}}', {
    mode: 0o640,
  });
  const library = createStationLibrary({ root, verifier });
  const a = (await library.add({ label: 'Alpha', baseUrl: 'https://a.invalid', apiKey: fakeKey })).station;
  const b = (await library.add({ label: 'Beta', baseUrl: 'https://b.invalid/v1/', apiKey: fakeKey })).station;
  const chains = createChainSettings({ root, library });
  const input = {
    expectedRevision: 0,
    main: [{ station: a.id, model: 'example-chat' }, { station: b.id, model: 'example-fast' }],
    group: { primary: { station: b.id, model: 'example-chat' },
      fallback: [{ station: a.id, model: 'example-fast' }], slowTimeoutMs: 9184 },
    background: [{ station: b.id, model: 'example-fold' }, { station: a.id, model: 'example-fold' }],
  };
  assert.deepEqual(chains.set(input), { revision: 1 });
  const raw = fs.readFileSync(file, 'utf8');
  const config = JSON.parse(raw);
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
  assert(!raw.endsWith('\n'));
  assert(!raw.includes(fakeKey));
  assert.equal(config.model, 'example-chat');
  assert.deepEqual(config.providerFailoverOrder, [a.id, b.id]);
  assert.deepEqual(config.modelPresets.keep, { custom: true });
  assert.deepEqual(config.untouched, { list: [2, 1] });
  const resolved = resolveProviderConfiguration(config, {}, { root });
  const topology = readProviderTopology({ ...config, providers: resolved.providers, allowProviderFailover: true,
    providerRegistry: resolved.availableProviders, foldModelChain: resolved.foldModelChain });
  const fromProvider = ({ stationKey, model }) => ({ station: stationKey, model });
  assert.deepEqual(topology.providers.map(fromProvider), input.main);
  const group = [topology.groupModel, ...topology.groupModelChain].map((spec) => {
    const { provider, model } = resolveCrossStation(spec, topology.providerRegistry);
    return { station: provider.stationKey, model };
  });
  assert.deepEqual(group, [input.group.primary, ...input.group.fallback]);
  assert.equal(topology.groupSlowTimeoutMs, input.group.slowTimeoutMs);
  assert.deepEqual(topology.foldModelChain.map((spec) => {
    const { station, model } = resolveFoldCandidate(spec, topology.providerRegistry);
    return { station, model };
  }), input.background);
  const tiers = backgroundChainTiers({ root, config });
  assert.deepEqual(tiers.map(({ station, model }) => ({ station, model })), input.background);
  assert.deepEqual(tiers.map(({ url }) => url), ['https://b.invalid/v1/chat/completions', 'https://a.invalid/v1/chat/completions']);
  const flag = deployProfile.stationLibrary;
  t.after(() => { deployProfile.stationLibrary = flag; });
  deployProfile.stationLibrary = undefined;
  assert.deepEqual(backgroundChainTiers({ root, config }), []);
  assert.throws(() => resolveProviderConfiguration(config, {}, { root }), /foldModelChain/);
  const mainOnly = resolveProviderConfiguration({ ...config, foldModelChain: [] }, {}, { root });
  assert.deepEqual(mainOnly.providers.map(fromProvider), input.main);
});

test('密钥路径和权限、敏感回显、只读内置站与保留站键', async (t) => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, '.env.openrouter'), 'NEWAPI_KEY=offline-builtin-6745\nNEWAPI_URL=https://fixtures.invalid\n');
  let fail = false;
  const library = createStationLibrary({ root, verifier: { async verify() {
    if (fail) throw new Error(fakeKey);
    return { ok: true, method: 'models', models: ['valid-model', fakeKey], raw: fakeKey };
  } } });
  const added = await library.add({ label: 'Newapi', baseUrl: 'https://test.invalid/v1/', apiKey: fakeKey });
  assert.notEqual(added.station.id, 'newapi');
  const reserved = await library.add({ label: 'Fold Endpoint', baseUrl: 'https://test.invalid', apiKey: fakeKey });
  assert.notEqual(reserved.station.id, 'fold-endpoint');
  const unicode = await library.add({ label: '示例站', baseUrl: 'https://test.invalid', apiKey: fakeKey });
  assert.match(unicode.station.id, /^[a-z][a-z0-9-]{1,31}$/);
  assert.deepEqual(added.station.models, ['valid-model']);
  const builtin = library.list().stations.find(({ id }) => id === 'newapi');
  assert.equal(builtin.source, 'builtin');
  assert.equal(builtin.status, 'ok');
  assert.equal(builtin.keyHint, '…6745');
  assert.throws(() => library.remove('newapi', { usedBy: [] }), { code: 'invalid' });
  fail = true;
  const checked = await library.verify(added.station.id);
  assert.equal(checked.verification.error.kind, 'network');
  assert(!JSON.stringify([library.list(), added, checked]).includes(fakeKey));
  await assert.rejects(library.update(added.station.id, { label: fakeKey }), { code: 'invalid', field: 'label' });
  const directory = path.join(root, 'secrets');
  const catalog = path.join(root, 'stations.json');
  const secrets = path.join(directory, 'stations.json');
  assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  assert.equal(fs.statSync(catalog).mode & 0o777, 0o600);
  assert.equal(fs.statSync(secrets).mode & 0o777, 0o600);
  assert(!fs.readFileSync(catalog, 'utf8').includes(fakeKey));
  assert.equal(JSON.parse(fs.readFileSync(secrets, 'utf8')).keys[added.station.id], fakeKey);
  const { availableProviders } = resolveProviderConfiguration({}, {
    NEWAPI_KEY: 'offline-builtin-6745', NEWAPI_URL: 'https://fixtures.invalid',
  }, { root });
  assert(availableProviders.some(({ name }) => name === added.station.id));
  const rechecked = library.list().stations.find(({ id }) => id === added.station.id);
  assert.equal(rechecked.status, 'ok');
  assert.equal(rechecked.lastVerification.error.kind, 'network');
  library.remove(added.station.id, { usedBy: [] });
  assert(!Object.hasOwn(JSON.parse(fs.readFileSync(secrets, 'utf8')).keys, added.station.id));
});

test('备用站换钥被拒、复验超时和旧验证失效时仍能按健康档装配', async t => {
  const root = fixture(t);
  const configFile = path.join(root, 'config.json');
  const catalogFile = path.join(root, 'stations.json');
  const secretFile = path.join(root, 'secrets/stations.json');
  fs.writeFileSync(configFile, '{"privateUserIds":["7"],"privateStreaming":false,"memoryHub":false}');
  const rejectedKey = fakeKey + '-rejected';
  let timeOut = false;
  const library = createStationLibrary({ root, verifier: { async verify({ apiKey, baseUrl }) {
    if (apiKey === rejectedKey) return { ok: false, error: { kind: 'auth' } };
    if (timeOut && baseUrl.includes('backup')) return { ok: false, error: { kind: 'timeout' } };
    return verifier.verify();
  } } });
  for (const label of ['alpha', 'backup']) {
    await library.add({ label, baseUrl: 'https://' + label + '.invalid', apiKey: fakeKey + '-' + label });
  }
  const main = ['alpha', 'backup'].map(station => ({ station, model: 'example-chat' }));
  createChainSettings({ root, library }).set({
    expectedRevision: 0, main, group: { primary: main[1], fallback: [main[0]], slowTimeoutMs: 9100 }, background: main,
  });
  const config = fs.readFileSync(configFile);
  const keys = fs.readFileSync(secretFile);
  const catalog = fs.readFileSync(catalogFile);
  const logs = [];
  const boot = () => resolveProviderConfiguration(JSON.parse(config), {}, { root, log: row => logs.push(row) });
  const healthy = boot();
  assert.deepEqual(healthy.providers.map(({ name }) => name), ['alpha', 'backup']);
  const { installPersonaPack } = require('../../core/contracts/persona-pack.js');
  const { personaPack } = require('../../persona/example/index.js');
  installPersonaPack(personaPack);
  const beforeRoot = process.env.AGENT_DEPLOY_ROOT;
  process.env.AGENT_DEPLOY_ROOT = root;
  t.after(() => {
    if (beforeRoot === undefined) delete process.env.AGENT_DEPLOY_ROOT;
    else process.env.AGENT_DEPLOY_ROOT = beforeRoot;
  });
  const { createOpenRouterBackend } = require('../../apps/engine/engine-openrouter-backend.js');
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    sent.push([String(url), options.headers.Authorization, JSON.parse(options.body).model]);
    return Response.json({ choices: [{ message: { content: '合成回复。' }, finish_reason: 'stop' }] });
  });
  async function answer(step) {
    const backend = createOpenRouterBackend({
      config: JSON.parse(config), env: {},
      files: { historyFile: path.join(root, 'history-' + step + '.json'),
        circuitFile: path.join(root, 'circuit-' + step + '.json'), usageLogFile: path.join(root, 'usage.jsonl') },
      memoryRuntimeRole: 'chat', log() {}, notify() {},
    });
    try {
      assert.equal(await backend.ask([{ type: 'text', text: '合成私聊' }], null, {
        source: 'telegram', trustZone: 'dm', chatId: '7', senderId: '7', causalIds: [String(step)],
      }), '合成回复。');
    } finally {
      await backend.close();
    }
  }
  const rotation = await library.update('backup', { apiKey: rejectedKey });
  assert.equal(rotation.verification.error.kind, 'auth');
  assert.equal(rotation.station.status, 'ok');
  assert.deepEqual(fs.readFileSync(secretFile), keys);
  assert.deepEqual(fs.readFileSync(catalogFile), catalog);
  assert.deepEqual(boot(), healthy);
  await answer(1);
  timeOut = true;
  const recheck = await library.verify('backup');
  assert.equal(recheck.verification.error.kind, 'timeout');
  assert.deepEqual(recheck.station.verification, rotation.station.verification);
  assert.deepEqual(createStationLibrary({ root }).list().stations.find(({ id }) => id === 'backup').lastVerification,
    recheck.verification);
  assert.deepEqual(boot(), healthy);
  await answer(2);
  assert.deepEqual(logs, []);
  assert.deepEqual(fs.readFileSync(configFile), config);

  const oldCatalog = JSON.parse(catalog);
  oldCatalog.stations[1].verification = recheck.verification;
  fs.writeFileSync(catalogFile, JSON.stringify(oldCatalog));
  const degraded = boot();
  assert.deepEqual(degraded.providers, healthy.providers.slice(0, 1));
  assert.deepEqual(degraded.groupRoutes, { primary: 'alpha:example-chat', fallback: [] });
  assert.deepEqual(degraded.foldModelChain, healthy.foldModelChain);
  const [privateBackup, groupBackup] = logs.splice(0);
  assert.match(privateBackup, /第 2 档 backup 不可用（未发布通过的验证），跳过/u);
  assert.match(groupBackup, /群聊链 backup:example-chat 不可用（未发布通过的验证），跳过/u);
  await answer(3);
  assert.deepEqual(sent, Array.from({ length: 3 }, () =>
    ['https://alpha.invalid/v1/chat/completions', 'Bearer ' + fakeKey + '-alpha', 'example-chat']));
  oldCatalog.stations[1].verification = JSON.parse(catalog).stations[1].verification;
  oldCatalog.stations[0].verification = null;
  fs.writeFileSync(catalogFile, JSON.stringify(oldCatalog));
  assert.deepEqual(boot().providers, healthy.providers.slice(1));
  const [privateAlpha, groupAlpha] = logs.splice(0);
  assert.match(privateAlpha, /第 1 档 alpha 不可用/u);
  assert.match(groupAlpha, /群聊链 alpha:example-chat 不可用/u);
  oldCatalog.stations[1].verification = null;
  fs.writeFileSync(catalogFile, JSON.stringify(oldCatalog));
  assert.throws(boot, /privateModelChain 没有可用档位/u);
});

test('仅供群聊的站从线路库整站缺失时，群链收敛到剩余档并记日志', async (t) => {
  const root = fixture(t);
  const configFile = path.join(root, 'config.json');
  const catalogFile = path.join(root, 'stations.json');
  fs.writeFileSync(configFile, '{"privateUserIds":["7"],"privateStreaming":false,"memoryHub":false}');
  const library = createStationLibrary({ root, verifier });
  for (const label of ['alpha', 'beta']) {
    await library.add({ label, baseUrl: 'https://' + label + '.invalid', apiKey: fakeKey + '-' + label });
  }
  const alpha = { station: 'alpha', model: 'example-chat' };
  createChainSettings({ root, library }).set({ expectedRevision: 0, main: [alpha],
    group: { primary: { station: 'beta', model: 'example-fast' }, fallback: [alpha], slowTimeoutMs: 9100 },
    background: [alpha] });
  const catalog = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
  catalog.stations = catalog.stations.filter(({ id }) => id !== 'beta');
  fs.writeFileSync(catalogFile, JSON.stringify(catalog));
  const logs = [];
  const resolved = resolveProviderConfiguration(JSON.parse(fs.readFileSync(configFile, 'utf8')), {},
    { root, log: row => logs.push(row) });
  assert.deepEqual(resolved.providers.map(({ name }) => name), ['alpha']);
  assert.deepEqual(resolved.groupRoutes, { primary: 'alpha:example-chat', fallback: [] });
  assert.deepEqual(logs, ['[provider-registry] 群聊链 beta:example-fast 不可用（没有已配置的可用线路），跳过']);
});

test('过期验证 CAS 失败，轮换密钥半途失败时不再路由到该站', async (t) => {
  const root = fixture(t);
  const first = createStationLibrary({ root, verifier });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const second = createStationLibrary({ root, verifier: { async verify() {
    await gate;
    return verifier.verify();
  } } });
  const input = { label: 'Sample', baseUrl: 'https://test.invalid', apiKey: fakeKey };
  const pending = second.add(input);
  const { station } = await first.add(input);
  release();
  await assert.rejects(pending, { code: 'conflict' });

  const secrets = path.join(root, 'secrets', 'stations.json');
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === secrets) throw Object.assign(new Error('测试中止密钥替换'), { code: 'EIO' });
    return rename(from, to);
  });
  const nextKey = fakeKey + '-next';
  await assert.rejects(first.update(station.id, { apiKey: nextKey }), { code: 'EIO' });
  fault.mock.restore();
  assert.equal(first.list().stations.find(({ id }) => id === station.id).status, 'unverified');
  assert.throws(() => resolveProviderConfiguration({}, {}, { root }), /缺少/);
  assert.equal((await first.update(station.id, { apiKey: nextKey })).station.status, 'ok');
});

test('恢复的旧线路密钥收紧权限，拒绝目录和文件符号链接', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'station-secret-mode-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const library = createStationLibrary({ root, verifier: {
    async verify() { return { ok: true, method: 'models', models: ['demo-model'] }; },
  } });
  const directory = path.join(root, 'secrets');
  const file = path.join(directory, 'stations.json');
  const { station } = await library.add({ label: 'Demo station', baseUrl: 'https://station.example.invalid',
    apiKey: 'fixture credential one' });
  fs.chmodSync(directory, 0o755);
  fs.chmodSync(file, 0o644);
  assert.equal(library.list().stations.find(entry => entry.id === station.id).status, 'ok');
  assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  const backup = path.join(root, 'backup');
  fs.renameSync(file, backup);
  fs.symlinkSync(backup, file);
  assert.throws(() => library.list(), /线路库密钥文件/u);
  fs.unlinkSync(file);
  fs.renameSync(backup, file);
  fs.renameSync(directory, backup);
  fs.symlinkSync(backup, directory);
  assert.throws(() => library.list(), /线路库密钥目录/u);
});

test('旧配置忽略非数组渠道链，隐式首站采用首个可用站', (t) => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    model: 'legacy-main', modelChain: 'legacy-invalid-value',
    groupModel: 'legacy-group', groupModelChain: ['backup:legacy-backup'],
    foldModelChain: ['fold-endpoint:legacy-fold'],
  }));
  const library = { list: () => ({ revision: 1, stations: [
    { id: 'missing-address', source: 'builtin', status: 'unverified', models: [] },
    { id: 'newapi', source: 'builtin', status: 'ok', models: [] },
    { id: 'backup', source: 'library', status: 'ok', models: [] },
  ] }) };
  assert.deepEqual(createChainSettings({ root, library }).get(), {
    revision: 0, main: [{ station: 'newapi', model: 'legacy-main' }],
    group: { primary: { station: 'newapi', model: 'legacy-group' },
      fallback: [{ station: 'backup', model: 'legacy-backup' }], slowTimeoutMs: 20000 },
    background: [{ station: 'fold-endpoint', model: 'legacy-fold' }],
  });
});

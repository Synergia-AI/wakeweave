// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createChainSettings } = require('../../../core/config/chain-settings.js');
const { createStationLibrary } = require('../../../providers/routing/station-library/index.js');
const { createDefaultVerifier } = require('../../../providers/routing/station-library/default-verifier.js');
const { createConsoleClient } = require('../../helpers/console-http.cjs');
const { api, authenticate, bytes, fixture, firstKey, secondKey } = require('../../helpers/console-server-fixture.cjs');

test('线路 PATCH 用已有验证器，失败时保留原字段、持久字节和三链引用', async t => {
  const f = fixture(t);
  const requests = [];
  const verifier = createDefaultVerifier({ outbound: {
    async request(url, options, purpose) {
      assert.equal(purpose, 'verify');
      requests.push([url, options.method ?? 'GET', options.headers.Authorization, options.body]);
      if (url.includes('rejected.example.invalid')) return new Response(null, { status: 401 });
      if (url === 'https://moved.example.invalid/v1/models') return new Response(null, { status: 404 });
      if (url.endsWith('/models')) return Response.json({ data: [{ id: 'fixture-model' }] });
      return Response.json({ choices: [{ message: { content: 'Hi' } }] });
    },
    readJson: response => response.json(),
  } });
  const stations = createStationLibrary({ root: f.root, verifier, now: () => new Date(f.now()) });
  const chains = createChainSettings({ root: f.root, library: stations });
  const client = await createConsoleClient(t, f.server({ stations, chains }));
  await authenticate(client, bytes(f.codeFile).trim());
  const { station } = await api(client, 'POST', '/stations', {
    label: 'Fixture', baseUrl: 'https://original.example.invalid', apiKey: firstKey,
  });
  assert.equal(station.status, 'ok');
  const route = `/stations/${station.id}`;
  const entry = { station: station.id, model: 'fixture-model' };
  const entries = { main: [entry], group: { primary: entry, fallback: [], slowTimeoutMs: 9000 }, background: [entry] };
  const configFile = path.join(f.root, 'config.json');
  const spec = `${entry.station}:${entry.model}`;
  // 从已有引用开始，兼容禁止创建线路库后台站的部署档案。
  fs.writeFileSync(configFile, JSON.stringify({ ...JSON.parse(bytes(configFile)), revision: 1,
    privateModelChain: [spec], groupModel: spec, groupSlowTimeoutMs: 9000, foldModelChain: [spec] }));
  const config = bytes(configFile);
  assert.deepEqual(await api(client, 'GET', '/chains'), { revision: 1, ...entries });
  const readFiles = () => ['stations.json', 'secrets/stations.json'].map(file => fs.readFileSync(path.join(f.root, file)));

  const same = await api(client, 'PATCH', route, { baseUrl: 'https://ORIGINAL.example.invalid:443/other/' });
  assert.equal(same.station.id, station.id);
  assert.equal(same.station.baseUrl, 'https://original.example.invalid/other/v1');
  assert.equal(same.verification.method, 'models');
  assert.deepEqual(requests.at(-1), [same.station.baseUrl + '/models', 'GET', `Bearer ${firstKey}`, undefined]);
  const before = await api(client, 'GET', '/stations');
  const persisted = readFiles();

  const moved = 'https://moved.example.invalid/v1';
  const requestCount = requests.length;
  const missingKey = await api(client, 'PATCH', route, { baseUrl: moved }, 422);
  assert.equal(missingKey.error.field, 'apiKey');
  assert.equal(requests.length, requestCount);
  assert.deepEqual(await api(client, 'GET', '/stations'), before);
  assert.deepEqual(readFiles(), persisted);

  const rejected = await api(client, 'PATCH', route, { baseUrl: 'https://rejected.example.invalid/v1', apiKey: secondKey });
  assert.equal(rejected.verification.error.kind, 'auth');
  assert.deepEqual(rejected.station, same.station);
  assert.deepEqual(await api(client, 'GET', '/stations'), before);
  assert.deepEqual(readFiles(), persisted);

  const needsModel = await api(client, 'PATCH', route, { baseUrl: moved, apiKey: secondKey }, 422);
  assert.deepEqual(needsModel.error.details, { needsProbeModel: true });
  assert.deepEqual(await api(client, 'GET', '/stations'), before);
  assert.deepEqual(readFiles(), persisted);

  const next = await api(client, 'PATCH', route, { baseUrl: moved, apiKey: secondKey, probeModel: entry.model });
  assert.equal(next.station.id, station.id);
  assert.equal(next.station.baseUrl, moved);
  assert.equal(next.verification.method, 'tiny-request');
  assert.deepEqual(requests.slice(-2), [
    [moved + '/models', 'GET', `Bearer ${secondKey}`, undefined],
    [moved + '/chat/completions', 'POST', `Bearer ${secondKey}`,
      JSON.stringify({ model: entry.model, max_tokens: 1, messages: [{ role: 'user', content: 'Hi' }] })],
  ]);
  assert.equal(JSON.parse(readFiles()[1]).keys[station.id], secondKey);
  assert.deepEqual(await api(client, 'GET', '/chains'), { revision: 1, ...entries });
  assert.equal(bytes(configFile), config);
  const used = await api(client, 'DELETE', route, undefined, 409);
  assert.deepEqual(used.error.details.usedBy, ['main', 'group', 'background']);
});

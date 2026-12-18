// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
require('../../../../apps/shared/install-agent-deploy-profile.js');
require('../../../../apps/shared/install-agent-persona-pack.js');
const { deployProfile } = require('../../../../deploy/profiles/example/index.cjs');
const { memoryHubBase } = require('../../../../core/config/memory-backend.js');
const baseUrl = 'https://memory.example.invalid/v1';
const dm = { context: 'dm' };

test('显式关闭优先于残留地址，公开档案没有默认远端', () => {
  assert.equal(memoryHubBase({ memoryService: { type: 'none' }, memoryHubBase: baseUrl }, deployProfile), null);
  assert.equal(memoryHubBase({}, deployProfile), null);
  assert.equal(memoryHubBase({ memoryService: { type: 'http', baseUrl } }, deployProfile), baseUrl);
});

function create(config, fetchImpl = assert.fail) {
  const { createMemoryService } = require('../../../../memory/recall/memory-service.js');
  return createMemoryService(config, { profile: deployProfile, fetchImpl });
}

test('默认不联网、不告警、不伪造写入', async () => {
  let calls = 0;
  const service = create({}, () => { calls++; });
  const { recallFromHubResult, buildHubRememberTool } = require('../../../../memory/recall/hub-memory.js');
  assert.equal(service.type, 'none');
  assert.deepEqual(await service.health(), { backend: 'local', connection: null });
  assert.deepEqual((await service.search({ q: '航标' }, dm)).data.items, []);
  assert.equal(await recallFromHubResult('上次去哪里', { service, log: assert.fail }), null);
  assert.deepEqual(await service.remember({ content: '航标' }, dm),
    { writeOutcome: 'not_configured', result: '未配置记忆服务' });
  assert.equal((await buildHubRememberTool({ service, log: assert.fail })
    .execute({ content: '航标' }, { hubContext: 'dm' })).writeOutcome, 'not_configured');
  assert.equal(calls, 0);
});

for (const type of ['http', 'fixture']) {
  test(type + ' 共用读写、召回确认、健康与四种回执契约', async () => {
    const { fixture } = require('./memory-service-fixture.cjs');
    const mock = fixture();
    const service = type === 'http' ? create({ memoryService: { type, baseUrl, token: 'sample-access' } }, mock.fetch)
      : mock.service;
    const body = { content: '航标', category: 'facts', importance: 5 };
    assert.equal((await service.health()).connection, 'connected');
    assert.equal((await service.remember(body, dm)).writeOutcome, 'stored');
    assert.equal((await service.remember(body, dm)).writeOutcome, 'rejected');
    for (const [content, expected] of [['待核对', 'manual_review'], ['无回包', 'unknown']]) {
      assert.equal((await service.remember({ ...body, content }, dm)).writeOutcome, expected);
    }
    assert.equal(mock.writes.length, 4);
    for (const mode of ['fts', 'both']) {
      const reply = await service.search({ q: '航标', mode, limit: 5, intent: 'auto_recall' }, dm);
      assert.equal(reply.data.items[0].content_preview, body.content);
      assert.equal(reply.data.trace_id, 7);
    }
    assert.equal((await service.get(1, dm)).data.content, body.content);
    assert.equal((await service.watch({ kind: 'trend', days: '7' }, dm)).status, 200);
    assert.equal((await service.receipt(7, { adapter: 'engine_bridge', stage: 'adapter_rendered',
      refs: [{ pool: 'memory', id: 1 }], roles: ['dynamic_recall'] })).status, 201);
    assert.equal(mock.receipts.length, 1);
    const { createTurnContextContributors } = require('../../../../memory/context/turn-context-contributors.js');
    const { recall } = createTurnContextContributors({ memoryService: service });
    const turn = await recall.contribute({ context: { hubContext: 'dm' }, recallText: '航标', log: assert.fail });
    assert.match(turn.block, /航标/);
    assert.ok(await recall.submitReceipt(turn.receipt, 'provider_submitted'));
    assert.equal(mock.receipts[1].body.stage, 'provider_submitted');
    if (type === 'http') {
      assert.equal(mock.calls.length, 13);
      for (const req of mock.calls) {
        assert.equal(req.headers.get('Authorization'), 'Bearer sample-access');
        assert.equal(req.headers.has('X-Hub-Principal'), false);
        assert.equal(req.redirect, 'error');
      }
    }
  });
}

test('机器样例逐条经过 HTTP 适配器，替身按场景隔离内容', async () => {
  const { fixture } = require('./memory-service-fixture.cjs');
  const examples = require('../../../../contracts/memory-service/examples.json');
  const mock = fixture();
  const cases = [...examples.cases];
  const service = create(examples.connection, async (url, options) => {
    const { request, response } = cases.shift();
    assert.equal(url, baseUrl + request.path);
    assert.equal(options.method || 'GET', request.method);
    assert.deepEqual(options.headers, request.headers);
    assert.equal(options.body, JSON.stringify(request.body));
    const result = await mock.fetch(url, options);
    assert.equal(result.status, response.status);
    assert.deepEqual(await result.clone().json(), response.body);
    for (const [key, value] of Object.entries(response.headers ?? {})) assert.equal(result.headers.get(key), value);
    return result;
  });
  assert.equal((await service.health()).connection, 'connected');
  const body = examples.cases[2].request.body;
  assert.equal((await service.remember(body, dm)).writeOutcome, 'stored');
  await service.search({ q: 'Beacon', mode: 'fts', limit: 8, intent: 'manual_search' }, dm);
  await service.search(examples.cases[4].request.body, { context: 'group:telegram:-812', recallAdapter: 'engine_bridge' });
  await service.get(1, dm);
  await service.receipt(7, examples.cases[6].request.body);
  await service.watch({ kind: 'trend', days: '7' }, dm);
  assert.equal(cases.length, 0);
  for (const sample of examples.writeResponses) {
    let calls = 0;
    const client = create(examples.connection, async () => {
      calls++;
      return Response.json(sample.body, { status: sample.status });
    });
    assert.equal((await client.remember(body, dm)).writeOutcome, sample.writeOutcome);
    assert.equal(calls, 1);
  }
});

test('导入替换整个连接，停用清理旧字段，非法配置不改变文件', () => {
  const { importConnection } = require('../../../../apps/scripts/memory/connect-memory.cjs');
  const config = { memoryHubBase: baseUrl, memoryHubServiceToken: 'b'.repeat(64), other: 7 };
  const store = { update: change => change(config) };
  for (const memoryService of [{ type: 'http' }, { type: 'bad' }, { type: 'http', baseUrl, token: 'bad\n' },
    { type: 'none', baseUrl }, { type: 'http', baseUrl, principal: 'sample' }]) {
    const initial = structuredClone(config);
    assert.throws(() => importConnection({ memoryService }, store));
    assert.deepEqual(config, initial);
  }
  const http = { type: 'http', baseUrl, token: 'sample-token' };
  importConnection({ memoryService: http }, store);
  assert.deepEqual(config, { memoryService: http, other: 7 });
  importConnection({ memoryService: { type: 'none' } }, store);
  assert.deepEqual(config, { memoryService: { type: 'none' }, other: 7 });
});

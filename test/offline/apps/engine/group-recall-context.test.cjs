// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { fragment, group_recall: contract, machine_group_reads: reads, service_contexts: [context],
  tool_responses: toolResponses } =
  require('../../../fixtures/memory-context.cjs');
const { path: watchPath } = require('../../../../contracts/interop/owner-watch/cases.json');

async function checkScenario(name) {
  require('../../../../apps/shared/install-agent-deploy-profile.js');
  const { recallFromHubResult } = require('../../../../memory/recall/hub-memory.js');
  const { legacy, confirmed, mismatched } = contract.responses;
  const duplicate = { ...confirmed, headers: [
    [contract.response_header, context], [contract.response_header, context],
  ] };
  const current = {
    legacy: [legacy], rollback: [confirmed, legacy, confirmed], confirmed: [confirmed],
    mismatched: [mismatched], duplicate: [duplicate], dm: [legacy],
    expanded: [confirmed, legacy],
  }[name];
  const expected = {
    legacy: [null], rollback: [[1], null, [1]], confirmed: [[1]],
    mismatched: [null], duplicate: [null], dm: [[1, 2]], expanded: [[1]],
  }[name];
  writeFileSync(join(process.env.AGENT_DEPLOY_ROOT, 'config.json'), JSON.stringify(fragment));
  let calls = 0;
  const requestContext = name === 'dm' ? 'dm' : context;
  const prompt = name === 'expanded' ? '还记得上次一起去哪里吗？' : contract.query;
  const query = name === 'expanded' ? '不同的合成摘要' : contract.query;
  globalThis.fetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.origin, fragment.memoryHubBase);
    assert.equal(options.headers.Authorization, `Bearer ${fragment.memoryHubServiceToken}`);
    assert.equal(options.headers['X-Hub-Context'], requestContext);
    assert.equal(url.searchParams.get('intent'), 'auto_recall');
    assert.equal(url.searchParams.get('mode'), name === 'expanded' && calls === 1 ? 'both' : 'fts');
    const { status, headers, memory_ids } = current[calls++];
    return Response.json({ trace_id: calls, items: memory_ids.map(id => ({
      pool: 'memory', id, content_preview: `${query} 合成卡片 ${id}`,
    })) }, { status, headers });
  };

  for (const wanted of expected) {
    const result = await recallFromHubResult(prompt, {
      base: fragment.memoryHubBase, context: requestContext, log() {},
    });
    if (wanted === null) {
      assert.equal(result, null);
      continue;
    }
    const records = result.block.split('\n').filter(line => line.startsWith('{')).map(JSON.parse);
    assert.deepEqual(records.map(record => record.memory_id), wanted);
    assert.deepEqual(result.receipt.refs.map(ref => ref.id), wanted);
    if (name === 'expanded') assert.equal(result.receipt.traceId, 1);
  }
  assert.equal(calls, current.length);
}

async function checkManualSearch() {
  require('../../../../apps/shared/install-agent-deploy-profile.js');
  require('../../../../apps/shared/install-agent-persona-pack.js');
  const { buildHubSearchTool } = require('../../../../memory/recall/hub-memory.js');
  writeFileSync(join(process.env.AGENT_DEPLOY_ROOT, 'config.json'), JSON.stringify(fragment));
  const requested = [];
  globalThis.fetch = async (address, options) => {
    const url = new URL(address);
    const scope = options.headers['X-Hub-Context'];
    requested.push(scope);
    assert.equal(url.origin, fragment.memoryHubBase);
    assert.equal(url.pathname, '/api/search');
    assert.equal(url.searchParams.get('intent'), 'manual_search');
    assert.equal(url.searchParams.get('q'), reads.query);
    assert.equal(options.headers.Authorization, 'Bearer ' + fragment.memoryHubServiceToken);
    return Response.json(reads.search[scope === context ? 'group' : 'dm'], {
      headers: { [contract.response_header]: scope },
    });
  };
  const manual = buildHubSearchTool({ base: fragment.memoryHubBase, log() {} });
  const [shared, privateCard] = reads.cards;
  const group = await manual.execute({ query: reads.query }, { hubContext: context });
  const dm = await manual.execute({ query: reads.query }, { hubContext: 'dm' });
  assert.deepEqual(requested, [context, 'dm']);
  assert.ok(group.result.includes(shared.content_preview));
  assert.ok(!group.result.includes(privateCard.content_preview));
  assert.ok(dm.result.includes(privateCard.content_preview));
}

async function checkToolResponse(toolName, scenario) {
  require('../../../../apps/shared/install-agent-deploy-profile.js');
  require('../../../../apps/shared/install-agent-persona-pack.js');
  const { buildHubSearchTool, buildHubGetTool, buildHubWatchTool, buildHubRememberTool } =
    require('../../../../memory/recall/hub-memory.js');
  writeFileSync(join(process.env.AGENT_DEPLOY_ROOT, 'config.json'), JSON.stringify(fragment));
  const captured = toolResponses[toolName];
  const [shared, privateCard] = reads.cards;
  const trusted = scenario === 'confirmed' || scenario === 'dm';
  const group = scenario !== 'dm';
  const scope = group ? context : 'dm';
  const options = { base: fragment.memoryHubBase, log() {} };
  const tools = {
    search: buildHubSearchTool,
    'search-post': buildHubSearchTool,
    detail: buildHubGetTool,
    'detail-shared': buildHubGetTool,
    watch: buildHubWatchTool,
    remember: buildHubRememberTool,
  };
  const extras = {
    watch: { path: watchPath, method: 'GET', args: {},
      status: 503, payload: { error: privateCard.content_preview } },
    remember: { path: '/api/memories', method: 'POST', args: { content: 'A synthetic observation.' },
      status: scenario === 'unconfirmed-created' ? 201 : 409, payload: { memory_id: privateCard.id } },
  };
  const { path: pathname, method, query, id } = captured || extras[toolName];
  const args = captured ? (query ? { query } : { memory_id: id }) : extras[toolName].args;
  let requests = 0;
  let parsed = false;
  let cancelled = false;
  globalThis.fetch = async (address, request) => {
    requests++;
    const url = new URL(address);
    assert.equal(url.origin, fragment.memoryHubBase);
    assert.equal(url.pathname, pathname);
    assert.equal(request.headers.Authorization, `Bearer ${fragment.memoryHubServiceToken}`);
    assert.equal(request.headers['X-Hub-Context'], scope);
    assert.equal(request.method, method);
    if (query) {
      const search = method === 'GET' ? Object.fromEntries(url.searchParams) : JSON.parse(request.body);
      assert.equal(search.q, query);
      assert.equal(search.intent, 'manual_search');
      assert.equal(search.mode, 'fts');
      assert.equal(Number(search.limit), 8);
    }
    let response;
    if (captured) {
      const { body, status, headers } = captured.responses[scenario];
      response = new Response(body, { status, headers });
    } else {
      const { payload, status } = extras[toolName];
      response = Response.json(payload, { status });
    }
    const { json, body } = response;
    response.json = () => { parsed = true; return json.call(response); };
    const cancel = body.cancel.bind(body);
    body.cancel = () => { cancelled = true; return cancel(); };
    return response;
  };
  const result = await tools[toolName](options).execute(args, { hubContext: scope });
  assert.equal(requests, 1);
  if (!trusted && toolName === 'remember') {
    assert.match(result.error, /未确认群场景/);
    assert.match(result.error, /结果待核对，先检索/);
    assert.equal(result.result, undefined);
    assert.equal(parsed, false);
    assert.equal(cancelled, true);
  } else if (!trusted) {
    assert.deepEqual(result, {
      error: '记忆服务未确认群场景，未使用结果。\nThe memory service did not confirm the group context. Its result was not used.',
    });
    assert.equal(parsed, false);
    assert.equal(cancelled, true);
  } else if (toolName === 'detail' && group) {
    assert.match(result.result, /读不到记忆/u);
    assert.ok(!result.result.includes(privateCard.content_preview));
  } else if (group) {
    assert.ok(result.result.includes(shared.content_preview));
    assert.ok(!result.result.includes(privateCard.content_preview));
  } else {
    assert.ok(result.result.includes(privateCard.content_preview));
  }
}

if (process.argv[2] === '--fixture') {
  const [name, scenario] = process.argv.slice(3);
  const run = scenario ? checkToolResponse(name, scenario) : name === 'manual' ? checkManualSearch() : checkScenario(name);
  run.catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
} else {
  function runFixture(title, ...args) {
    test(title, t => {
      const root = mkdtempSync(join(tmpdir(), 'recall-context-'));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const result = spawnSync(process.execPath, [__filename, '--fixture', ...args], {
        cwd: resolve(__dirname, '../../../..'), encoding: 'utf8', timeout: 10_000,
        env: { HOME: root, TMPDIR: root, OPENSSL_CONF: '/dev/null', AGENT_DEPLOY_ROOT: root,
          AGENT_DEPLOY_PROFILE: 'example', AGENT_PERSONA_PACK: 'example' },
      });
      assert.equal(result.status, 0, result.stderr || result.error?.message);
    });
  }
  for (const name of ['legacy', 'rollback', 'confirmed', 'mismatched', 'duplicate', 'dm', 'expanded', 'manual']) {
    const title = name === 'manual' ? '公开群主动检索只渲染样本中的共享卡' : `公开自动召回核对本次场景：${name}`;
    runFixture(title, name);
  }
  for (const tool of ['search', 'search-post', 'detail']) {
    for (const scenario of ['legacy', 'mismatched', 'duplicate', 'confirmed', 'dm']) {
      runFixture(`公开记忆工具核对本次场景：${tool} ${scenario}`, tool, scenario);
    }
  }
  for (const scenario of ['authentication_required', 'invalid_identity']) {
    runFixture(`公开群不解析未经确认的拒绝正文：${scenario}`, 'search', scenario);
  }
  runFixture('公开群手表查询丢弃无确认头的错误正文', 'watch', 'legacy');
  runFixture('公开群写入工具不使用未经确认的冲突回包', 'remember', 'legacy');
  runFixture('公开群未确认写入成功时先检索且不读取正文', 'remember', 'unconfirmed-created');
  runFixture('公开群按编号读取已确认的共享卡', 'detail-shared', 'confirmed');
}

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const profile = require('../../../../apps/shared/install-agent-deploy-profile.js');
require('../../../../apps/shared/install-agent-persona-pack.js');

const { requirePersonaSection } = require('../../../../core/contracts/persona-pack.js');
const { bindHeartbeatContext } = require('../../../../core/turn/heartbeat-context.js');
const { runtimeName } = require('../../../../core/contracts/runtime-identity.cjs');
const contract = require('../../../../contracts/interop/memory-recall/cases.json');
const { group_recall: auth } = require('../../../fixtures/memory-context.cjs');
const names = requirePersonaSection('names');
const principal = profile.memoryService.type === 'none' ? undefined : names.agent.toLowerCase();
const identity = principal ? { 'X-Hub-Principal': principal } : {};
const adapter = profile.runtimeIdentity?.recallAdapter ?? 'engine_bridge';
const watchPath = profile.memoryService.type === 'none' ? runtimeName('ownerWatchEndpoint') : `/api/${names.owner.toLowerCase()}-state/watch`;

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  buildHubRememberTool, buildHubSearchTool, buildHubGetTool, buildHubWatchTool,
  recallFromHubResult, submitRecallReceipt,
} = require('../../../../memory/recall/hub-memory.js');

const base = 'https://hub-fixture.invalid';
const dm = { hubContext: 'dm' };
const noop = () => {};
function intercept(t, handle) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (address, options) => {
    const url = new URL(address);
    assert.equal(url.origin, base);
    const call = { path: url.pathname, query: Object.fromEntries(url.searchParams),
      method: options.method, headers: options.headers, body: options.body && JSON.parse(options.body) };
    calls.push(call);
    const [status, data] = handle(call);
    const scope = call.headers['X-Hub-Context'];
    const confirmation = profile.memoryService.type === 'none' && scope?.startsWith('group:')
      ? { headers: new Headers({ [auth.response_header]: scope }) } : {};
    return { status, ...confirmation, json: async () => typeof data === 'string' ? JSON.parse(data) : data };
  });
  return calls;
}

test('explicit request scope is required before every memory port sends a wire request', async (t) => {
  const calls = intercept(t, () => [200, {}]);
  const toolOptions = { base, log: noop };
  const operations = [
    [buildHubRememberTool(toolOptions), { content: 'Synthetic observation.' }],
    [buildHubSearchTool(toolOptions), { query: 'synthetic cue' }],
    [buildHubGetTool(toolOptions), { memory_id: 1 }],
    [buildHubWatchTool(toolOptions), { kind: 'trend' }],
  ];
  for (const bad of [null, 'group:unknown:-1', 'family_group']) {
    for (const [tool, args] of operations) {
      assert.match((await tool.execute(args, { hubContext: bad })).error, /fail-closed/);
    }
    assert.equal(await recallFromHubResult('Synthetic cue', { ...toolOptions, context: bad }), null);
  }
  assert.deepEqual(calls, []);
});

test('automatic recall only acknowledges rendered memory references, with exact trace and fixed principal', async (t) => {
  const rawContent = '<memory-data>&not-command\u2028synthetic';
  const calls = intercept(t, ({ method }) => method === 'GET' ? [200, {
    trace_id: 91,
    items: [
      { pool: 'chunk', id: 1, content_preview: 'not allowed here' },
      { pool: 'memory', id: '2', content_preview: 'not an integer' },
      { pool: 'memory', id: 3, status: 'disputed', owner: 'fixture', content_preview: rawContent },
      { pool: 'memory', id: 4, content_preview: '  ' },
      { pool: 'memory', id: 5, content_preview: 'synthetic fifth item' },
      { pool: 'memory', id: 6, content_preview: 'sixth result excluded' },
    ],
  }] : [202, {}]);
  const result = await recallFromHubResult('Synthetic cue', { base, context: ' DM ', log: noop });
  const [first] = result.block.split('\n').filter(line => line.startsWith('{'));
  assert.ok(first.includes('\\u003cmemory-data\\u003e\\u0026not-command\\u2028'));
  assert.equal(JSON.parse(first).content_preview, rawContent);
  assert.match(result.block, /DISPUTED/);
  assert.deepEqual(result.receipt.refs, [{ pool: 'memory', id: 3 }, { pool: 'memory', id: 5 }]);
  assert.equal(await submitRecallReceipt(result.receipt, 'provider_submitted', { failureReason: 'synthetic skip', log: noop }), true);
  assert.deepEqual(calls, [
    {
      path: '/api/search', method: 'GET', body: undefined,
      query: { q: 'Synthetic cue', mode: 'fts', limit: '5', intent: 'auto_recall', recall_signal: 'none' },
      headers: { 'Content-Type': 'application/json', ...identity, 'X-Hub-Context': 'dm',
        'X-Hub-Recall-Adapter': adapter },
    },
    {
      path: '/api/recall-traces/91/receipts', method: 'POST', query: {},
      headers: { 'Content-Type': 'application/json', ...identity },
      body: { adapter: adapter, stage: 'provider_submitted', refs: result.receipt.refs,
        roles: ['dynamic_recall'], failure_reason: 'synthetic skip' },
    },
  ]);
});

test('watch never shares auto-recall request fields and manual search keeps scope', async (t) => {
  const calls = intercept(t, ({ path }) => path === watchPath
    ? [200, { fields: ['synthetic'] }] : [200, { total: 0, items: [] }]);
  const options = { base, log: noop };
  assert.equal((await buildHubWatchTool(options).execute({ kind: 'nights', days: 999 }, dm)).result,
    '{"fields":["synthetic"]}');
  await buildHubSearchTool(options).execute({ query: 'phrase = & 🦊', limit: 99 }, { hubContext: ' GROUP:TELEGRAM:-812 ' });
  assert.deepEqual(calls.map(({ path, query, headers }) => [path, query, headers]), [
    [watchPath, { kind: 'nights', days: '120' },
      { 'Content-Type': 'application/json', ...identity, 'X-Hub-Context': 'dm' }],
    ['/api/search', { q: 'phrase = & 🦊', mode: 'fts', limit: '20', intent: 'manual_search' },
      { 'Content-Type': 'application/json', ...identity, 'X-Hub-Context': 'group:telegram:-812' }],
  ]);
});

test('authoritative group text, reply and per-chat window stay separate on the wire', async (t) => {
  const calls = intercept(t, ({ body }) => [200, { items: [
    { pool: 'memory', id: 1, content_preview: body.q },
  ] }]);
  const a = 'fixture-chat-a';
  const b = 'fixture-chat-b';
  const group = 'group:telegram:-812';
  const at = '2026-01-03T00:00:00.000Z';
  const batch = id => `【Telegram 群聊｜fixture】\n【本批】\n[${at}] fixture (msg#${id})：Only envelope prefix.`;
  const msg = (messageId, text, extra = {}) => ({ messageId, text, sentAt: at, senderIsBot: false,
    replyToMessageId: null, ...extra });
  const first = '你还记得' + '合成输入🦊'.repeat(90) + '吗';
  const common = { base, context: group, log: noop };
  const firstResult = await recallFromHubResult(batch(1), {
    ...common, chatId: a, targetMessageIds: [1], messages: [msg('telegram:-812:1', first)],
  });
  assert.ok(firstResult.block);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].body.q, '合成输入🦊'.repeat(90));
  assert.equal(calls[0].body.recall_signal, 'history');
  assert.equal(calls[0].body.context_lines, undefined);

  const reply = msg('telegram:-812:81', 'Synthetic bot reply.', { senderIsBot: true });
  const turn = { ...common, chatId: a, targetMessageIds: [2],
    messages: [msg('telegram:-812:2', '好', { replyToMessageId: reply.messageId }), reply] };
  assert.ok((await recallFromHubResult(batch(2), turn)).block);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.q, '好');
  assert.equal(calls[1].body.recall_gate, 'window');
  assert.deepEqual(JSON.parse(calls[1].body.context_lines), [first, reply.text]);

  assert.equal(await recallFromHubResult(batch(2), {
    ...common, context: 'group:telegram:-813', chatId: b, targetMessageIds: [2],
    messages: [msg('telegram:-813:2', '好')],
  }), null);
  assert.equal(calls.length, 2);
});

assert.equal(contract.version, 1);

function searchRequest(query, method, context, automatic) {
  const fields = { q: query, mode: 'fts', limit: automatic ? 5 : 8,
    intent: automatic ? 'auto_recall' : 'manual_search',
    ...(automatic && { recall_signal: 'none' }) };
  return {
    path: '/api/search', method,
    headers: { 'Content-Type': 'application/json', ...identity, 'X-Hub-Context': context,
      ...(automatic && { 'X-Hub-Recall-Adapter': adapter }) },
    query: method === 'GET' ? Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, String(value)])) : {},
    body: method === 'POST' ? fields : undefined,
  };
}

for (const boundary of contract.query_boundaries) {
  test(`共用样本：${boundary.name}在主动和自动桥入口都保留完整查询`, async t => {
    const query = boundary.repeat.repeat(boundary.count) + boundary.tail;
    const calls = intercept(t, () => [200, { total: 0, items: [] }]);
    const timeout = t.mock.method(AbortSignal, 'timeout');
    const options = { base, log: noop };
    await buildHubSearchTool(options).execute({ query: `  ${query}  ` }, dm);
    assert.equal(await recallFromHubResult(query, { ...options, context: 'dm' }), null);
    assert.deepEqual(calls, [
      searchRequest(query, boundary.full_method, 'dm', false),
      searchRequest(query, boundary.full_method, 'dm', true),
    ]);
    assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[15000], [3000]]);
  });
}

test('共用样本：短群焦点与上下文分别送出，话题窗请求使用 POST', async t => {
  const sample = contract.group_window;
  const calls = intercept(t, () => [200, { items: [] }]);
  const chatId = sample.context.split(':').at(-1);
  const sentAt = '2026-01-03T00:00:00.000Z';
  const message = (id, text, extra = {}) => ({
    messageId: `telegram:${chatId}:${id}`, text, sentAt, senderIsBot: false, ...extra,
  });
  const prior = message(1, sample.previous);
  const reply = message(2, sample.reply, { senderIsBot: true });
  const focus = message(3, sample.focus, { replyToMessageId: reply.messageId });
  const options = { base, log: noop, context: sample.context, chatId };
  const batch = 'TG_GROUP_BATCH_V2\nTARGET';
  await recallFromHubResult(batch, { ...options, targetMessageIds: [1], messages: [prior] });
  const priorCount = calls.length;
  await recallFromHubResult(batch, { ...options, targetMessageIds: [3], messages: [focus, reply] });
  const [request] = calls.slice(priorCount);
  assert.equal(calls.length, priorCount + 1);
  const expected = searchRequest(sample.focus, 'POST', sample.context, true);
  assert.deepEqual({ ...request, body: { ...request.body, context_lines: JSON.parse(request.body.context_lines) } }, {
    ...expected, body: { ...expected.body, context_lines: [sample.previous, sample.reply],
      recall_gate: 'window', recall_focus: sample.focus },
  });
});

test('共用样本：私聊命中与群聊不可见按实际请求语境区分', async t => {
  const sample = contract.visibility;
  const calls = intercept(t, ({ headers }) => [200,
    headers['X-Hub-Context'] === sample.dm ? sample.visible : sample.invisible]);
  const options = { base, log: noop };
  const visible = await recallFromHubResult(sample.prompt, { ...options, context: sample.dm });
  assert.ok(visible.block.includes(sample.visible.items[0].content_preview));
  assert.equal(visible.receipt.traceId, sample.visible.trace_id);
  assert.equal(await recallFromHubResult(sample.prompt, { ...options, context: sample.group }), null);
  const manual = buildHubSearchTool(options);
  const direct = context => manual.execute({ query: sample.query }, { hubContext: context });
  assert.ok((await direct(sample.dm)).result.includes(sample.visible.items[0].content_preview));
  assert.equal((await direct(sample.group)).result, '没有命中。可以换更短的关键词再试。');
  assert.deepEqual(calls.map(({ query, headers }) => [
    query.q, query.mode, query.intent, headers['X-Hub-Context'], headers['X-Hub-Principal'],
  ]), [
    [sample.query, 'fts', 'auto_recall', sample.dm, principal],
    [sample.query, 'fts', 'auto_recall', sample.group, principal],
    [sample.query, 'both', 'auto_recall', sample.group, principal],
    [sample.query, 'fts', 'manual_search', sample.dm, principal],
    [sample.query, 'fts', 'manual_search', sample.group, principal],
  ]);
});

test('共用样本：交错的状态与池输出、实际渲染引用和回执 HTTP 解析', async t => {
  const sample = contract.mixed;
  const receiptCase = contract.receipt;
  let search = sample.response;
  let ack;
  const calls = intercept(t, ({ path }) => path === '/api/search'
    ? [200, search] : [ack.status, ack.raw_body]);
  const options = { base, log: noop, context: 'dm' };
  const result = await recallFromHubResult(sample.prompt, options);
  const lines = result.block.split('\n').filter(line => line.startsWith('{'));
  const records = lines.map(JSON.parse);
  assert.deepEqual(records.map(record => record.memory_id), sample.bridge_auto_ids);
  assert.deepEqual(records.map(record => record.status), ['disputed', 'archived', 'superseded']);
  assert.ok(lines[0].includes('\\u003cmemory-data\\u003e\\u0026'));
  assert.ok(lines[0].includes('\\u2028'));
  assert.equal(records[0].content_preview, sample.response.items[1].content_preview);
  assert.equal(records[0].evidence_kind, sample.response.items[1].evidence_kind);
  assert.match(records[0].warning, /^DISPUTED:/);
  const refs = sample.bridge_auto_ids.map(id => ({ pool: 'memory', id }));
  assert.deepEqual(result.receipt, { base, adapter, traceId: sample.response.trace_id, refs });

  const manual = await buildHubSearchTool(options).execute({ query: sample.query }, dm);
  assert.deepEqual(manual.result.split('\n').slice(1).map(line => line.match(/^- \[([^\]]+)\]/)[1]),
    sample.manual_labels.bridge);

  const timeout = t.mock.method(AbortSignal, 'timeout');
  for (ack of receiptCase.acknowledgements) {
    assert.equal(await submitRecallReceipt(result.receipt, receiptCase.bridge_stage, {
      failureReason: receiptCase.bridge_failure_reason, log: noop,
    }), ack.accepted);
    assert.deepEqual(calls.at(-1), {
      path: `/api/recall-traces/${sample.response.trace_id}/receipts`, method: 'POST', query: {},
      headers: { 'Content-Type': 'application/json', ...identity },
      body: { adapter, stage: receiptCase.bridge_stage, refs, roles: receiptCase.roles,
        failure_reason: receiptCase.bridge_failure_reason },
    });
  }
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments),
    receiptCase.acknowledgements.map(() => [750]));

  for (const traceId of [...receiptCase.invalid_trace_ids, undefined]) {
    search = { ...sample.response, trace_id: traceId };
    const invalid = await recallFromHubResult(sample.prompt, options);
    assert.equal(invalid.block, result.block);
    assert.equal(invalid.receipt, null);
    const before = calls.length;
    assert.equal(await submitRecallReceipt({ ...result.receipt, traceId }, receiptCase.bridge_stage), false);
    assert.equal(calls.length, before);
  }
});

async function writeOnce(t, respond) {
  const calls = intercept(t, respond);
  const tool = buildHubRememberTool({ base, log: noop });
  const context = bindHeartbeatContext(dm, {
    runId: 'fixture', boundary() {}, readSignal: new AbortController().signal,
  });
  const reply = await tool.execute({ content: '合成航标' }, context);
  assert.deepEqual(calls.map(c => [c.method, c.path]), [['POST', '/api/memories']]);
  return reply;
}

function assertUncertain(reply, diagnosis) {
  assert.match(reply.error, /结果待核对，先检索/);
  assert.match(reply.error, diagnosis);
  assert.doesNotMatch(reply.error, /之后再补记|已记住|重复|#undefined/);
  assert.equal(reply.result, undefined);
  assert.equal(reply.heartbeatEvidence, undefined);
}

for (const message of ['等待响应超时', '写后断连']) {
  test(`${message}后先检索，已提交的请求只发一次`, async t => {
    const received = [];
    const reply = await writeOnce(t, ({ body }) => {
      received.push(body.content);
      throw new Error(message);
    });
    assert.deepEqual(received, ['合成航标']);
    assertUncertain(reply, new RegExp(message));
  });
}
for (const status of [200, 202, 408, 502, 504]) {
  test(`写入 HTTP ${status} 无法确定结果时保留诊断`, async t => {
    const reply = await writeOnce(t, () => [status, { error: { code: 'worker_error' } }]);
    assertUncertain(reply, new RegExp(`HTTP ${status}`));
  });
}

for (const [data, diagnosis] of [
  [{ error: { code: 'integrity_conflict', message: '约束冲突' } }, /integrity_conflict/],
  [{ memory_id: 7 }, /HTTP 409/],
  [{ code: 'integrity_conflict', outcome: 'duplicate_exact' }, /integrity_conflict/],
  [{ outcome: 'duplicate_exact', conflict: 'write_intent_changed' }, /write_intent_changed/],
  [{ conflict: 'duplicate_or_similar', error: { code: 'integrity_conflict' } }, /integrity_conflict/],
  [{ outcome: 'unclassified' }, /unclassified/],
]) {
  test(`不能把 ${JSON.stringify(data)} 判为重复`, async t => {
    assertUncertain(await writeOnce(t, () => [409, data]), diagnosis);
  });
}
for (const data of [
  { outcome: 'duplicate_exact', conflict: 'duplicate_or_similar' },
  { outcome: 'similar_existing' },
  { conflict: 'duplicate_or_similar' },
  { error: { code: 'duplicate_exact' } },
  { outcome: 'duplicate_or_similar_private', conflict: 'duplicate_or_similar_private' },
]) {
  test(`识别已知重复且不回显私密编号 ${JSON.stringify(data)}`, async t => {
    const reply = await writeOnce(t, () => [409, { ...data, memory_id: 7 }]);
    assert.equal(reply.writeOutcome, 'rejected');
    assert.match(reply.result, /重复/);
    assert.equal(reply.result.includes('#7'), data.conflict !== 'duplicate_or_similar_private');
    assert.equal(reply.heartbeatEvidence, undefined);
  });
}

for (const body of [null, '{', {}, ...[0, -1, 1.1, '1', 2 ** 53].map(memory_id => ({ memory_id }))]) {
  test(`不采信 201 的畸形编号或正文 ${JSON.stringify(body)}`, async t => {
    assertUncertain(await writeOnce(t, () => [201, body]), /HTTP 201/);
  });
}
test('正安全整数保留提示及心跳证据', async t => {
  const id = Number.MAX_SAFE_INTEGER;
  const reply = await writeOnce(t, () => [201, { memory_id: id, warnings: ['仅关键词'] }]);
  assert.equal(reply.writeOutcome, 'stored');
  assert.equal(reply.result, `已记住，记忆 #${id}。（提醒：仅关键词）`);
  assert.deepEqual(reply.heartbeatEvidence, { kind: 'hub_remember', memoryId: id });
});

test('X9 正文落盘后仅显式原样补登记，只有成功回包产生一次心跳证据', async t => {
  const replies = [
    [202, { outcome: 'pending_reconciliation', manual_review: false,
      warnings: ['正文已落盘，请以原身份原样重试补登记'] }],
    [200, { outcome: 'recovered', memory_id: 3, warnings: ['已补登记，请核对索引'] }],
  ];
  const calls = intercept(t, () => replies.shift());
  const tool = buildHubRememberTool({ base, log: noop });
  const context = bindHeartbeatContext(dm, {
    runId: 'fixture', boundary() {}, readSignal: new AbortController().signal,
  });
  const args = { content: 'conflictbeacon' };
  const pending = await tool.execute(args, context);
  assert.equal(calls.length, 1);
  assertUncertain(pending, /HTTP 202/);
  const recovered = await tool.execute(args, context);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], calls[0]);
  assert.equal(calls[0].path, '/api/memories');
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].body, { ...args, category: 'facts', importance: 5 });
  assert.deepEqual(recovered, {
    writeOutcome: 'stored',
    result: '已记住，记忆 #3。（提醒：已补登记，请核对索引）',
    heartbeatEvidence: { kind: 'hub_remember', memoryId: 3 },
  });
  assert.match(pending.error, /待补登记/);
  assert.doesNotMatch(pending.error, /原样重试/);
});

test('X9 人工核对分支不建议重试，也不给出成功证据', async t => {
  const reply = await writeOnce(t, () => [202, { outcome: 'pending_reconciliation', manual_review: true }]);
  assertUncertain(reply, /HTTP 202.*人工核对/);
  assert.doesNotMatch(reply.error, /重试/);
});

test('X9 畸形或矛盾的 200 不能充当补登记成功凭据', async t => {
  const ok = { outcome: 'recovered', memory_id: 3 };
  for (const data of [null, '{', { memory_id: 3 }, { ...ok, outcome: 'pending_reconciliation' },
    { ...ok, error: { code: 'worker_error' } }, { ...ok, conflict: 'duplicate_exact' },
    { ...ok, manual_review: true }, { ...ok, ok: false }, { ...ok, code: 'integrity_conflict' },
    ...[undefined, 0, -1, 1.1, '3', 2 ** 53].map(memory_id => ({ ...ok, memory_id }))]) {
    await t.test(JSON.stringify(data), async sub => {
      assertUncertain(await writeOnce(sub, () => [200, data]), /HTTP 200/);
    });
  }
});

test('X1 写后超时的未知回包只提示核对，不发第二笔请求', async t => {
  const reply = await writeOnce(t, () => [503, {
    ok: false, deliveryState: 'unknown',
    error: { code: 'member_host_result_unknown', details: { retryable: false } },
  }]);
  assertUncertain(reply, /HTTP 503.*member_host_result_unknown/);
  assert.match(reply.error, /请勿直接重发/);
});

for (const status of [401, 403, 429, 500, 502, 503, 504]) {
  test(`X9 HTTP ${status} 不因正文带有补登记字段误报成功或重写`, async t => {
    const reply = await writeOnce(t, () => [status, { outcome: 'recovered', memory_id: 3 }]);
    if (status >= 500) assertUncertain(reply, new RegExp(`HTTP ${status}`));
    else assert.deepEqual(reply, { error: `写入失败（HTTP ${status}）：未知错误` });
  });
}

for (const status of [401, 403, 429, 500, 503, 599, 200, 422]) {
  test(`明确回忆线索下 FTS 返回 ${status} 的请求序列`, async t => {
    const calls = intercept(t, () => [status, { items: [] }]);
    const question = '还记得上次一起去哪里吗？';
    const context = status === 403 ? 'group:telegram:-812' : 'dm';
    const result = await recallFromHubResult(question, { base, context, log: noop });
    assert.equal(result, null);
    assert.deepEqual(calls.map(c => c.query.mode), [200, 422].includes(status) ? ['fts', 'both'] : ['fts']);
  });
}

test('X9-L 旧馆登记中断后显式重交仍无编号，需人工核对正文和元数据', async t => {
  const replies = [
    [409, { error: { code: 'integrity_conflict' } }],
    [409, { outcome: 'duplicate_or_similar_private', memory_id: null }],
  ];
  const calls = intercept(t, () => replies.shift());
  const tool = buildHubRememberTool({ base, log: noop });
  const context = bindHeartbeatContext(dm, {
    runId: 'fixture', boundary() {}, readSignal: new AbortController().signal,
  });
  const write = () => tool.execute({ content: '合成航标' }, context);
  assertUncertain(await write(), /integrity_conflict/);
  assert.equal(calls.length, 1);
  const second = await write();
  assert.deepEqual(calls, [calls[0], calls[0]]);
  assert.equal(second.writeOutcome, 'manual_review');
  assertUncertain(second, /请勿直接重发.*HTTP 409.*需人工核对.*正文.*元数据/);
  assert.doesNotMatch(second.error, /#|不用再记/);
});

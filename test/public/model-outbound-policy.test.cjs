// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { installPeer } = require('../helpers/model-outbound-peer.cjs');
const { createModelOutbound, withModelOutbound } = require('../../core/transport/model-outbound.js');
const { createDefaultVerifier } = require('../../providers/routing/station-library/default-verifier.js');
const { streamChat } = require('../../providers/openai-compatible/provider-chat-stream.js');
const { callChatChain } = require('../../providers/openai-compatible/provider-chat-json.js');

const origin = 'http://first.fixture.invalid';
const sensitive = { address: '10.22.0.1', family: 4 };
const permitted = { address: '2600::42', family: 6 };
const offlineKey = 'fixture-no-real-key';

test('验证与回合共用地址策略，双栈拨号使用本次校验返回的地址', async t => {
  const connected = installPeer(t, { verifyLookup: true });
  let answer = [permitted];
  let lookups = 0;
  const resolve = (host, options, callback) => {
    assert.equal(host, 'first.fixture.invalid');
    assert.equal(options.all, true);
    lookups++;
    callback(null, answer);
  };
  const outbound = createModelOutbound({}, { resolve });
  const verifier = createDefaultVerifier({ outbound });
  assert.equal((await verifier.verify({ baseUrl: origin + '/v1', apiKey: offlineKey })).ok, true);
  assert.deepEqual(connected, [permitted.address]);
  assert.equal(lookups, 1);
  answer = [permitted, sensitive];
  await assert.rejects(outbound.request(origin + '/echo'), { code: 'MODEL_ADDRESS_BLOCKED' });
  assert.equal(lookups, 2);
  assert.equal(connected.length, 1);
  const allowed = createModelOutbound({ allowHosts: ['FIRST.fixture.invalid.'] }, { resolve });
  answer = [sensitive];
  assert.equal((await allowed.request(origin + '/echo')).status, 200);
  assert.deepEqual(connected, [permitted.address, sensitive.address]);
});

test('对归一化后的 IPv4、IPv6 与元数据敏感地址拒绝，并允许明确的本机地址', async t => {
  const wire = t.mock.method(globalThis, 'fetch', async () => new Response('{}'));
  const policy = createModelOutbound();
  const azureWireServer = [168, 63, 129, 16].join('.');
  for (const host of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.0.1', '169.254.169.254',
    azureWireServer, '100.100.100.200', '[::1]', '[::ffff:10.0.0.1]', '[fd00::1]', '[fe80::1]']) {
    await assert.rejects(policy.request(`http://${host}`), { code: 'MODEL_ADDRESS_BLOCKED' });
  }
  assert.equal(wire.mock.callCount(), 0);
  const permittedPolicy = createModelOutbound({ allowHosts: ['::1'] });
  assert.equal((await permittedPolicy.request('http://[::1]')).ok, true);
  assert.equal(wire.mock.callCount(), 1);
});

test('显式跟随跳转只记录两个来源和状态码，Fetch 按原规则处理转发', async t => {
  installPeer(t);
  const log = [];
  const outbound = createModelOutbound({ redirects: 'follow' }, { log: line => log.push(line) });
  const init = { method: 'POST', headers: { Authorization: 'Bearer ' + offlineKey }, body: '合成正文' };
  const control = await (await fetch(origin + '/across', init)).json();
  const candidate = await (await outbound.request(origin + '/across', init)).json();
  assert.deepEqual(candidate.wire, control.wire);
  assert.equal(Buffer.from(candidate.wire[3], 'base64').toString(), init.body);
  assert(!candidate.wire[2].some(value => value.includes(offlineKey)));
  assert.deepEqual(log, ['[model-outbound] http://first.fixture.invalid -> http://next.fixture.invalid HTTP 307']);
});

test('控制台默认验证允许同源跳转，家用手动档保留原 307 结果', async t => {
  const connected = installPeer(t);
  const verify = (segment, settings) => createDefaultVerifier({ outbound: createModelOutbound(settings) })
    .verify({ baseUrl: origin + segment + '/v1', apiKey: offlineKey });
  assert.equal((await verify('/verify-same')).ok, true);
  assert.equal(connected.length, 2);
  assert.equal((await verify('/verify-cross')).ok, false);
  assert.equal(connected.length, 3);
  const manual = await verify('/verify-same', { redirects: 'follow', verificationRedirects: 'manual' });
  assert.deepEqual(manual.error, { kind: 'bad_response', status: 307 });
  assert.equal(connected.length, 4);
});

test('按解压后的字节计数，1 KiB 预算拒绝更小的压缩报文', async t => {
  installPeer(t);
  const outbound = createModelOutbound({ responseBytes: 1024 });
  const res = await outbound.request(origin + '/compressed');
  assert(Number(res.headers.get('content-length')) < 1024);
  assert.equal(res.headers.get('content-encoding'), 'gzip');
  await assert.rejects(outbound.readJson(res), { code: 'MODEL_RESPONSE_TOO_LARGE' });
});

const firstDelta = 'data: {"choices":[{"delta":{"content":"合成"},"finish_reason":"stop"}]}\r\n\r\n';
const success = 'data: [DONE]\n\n';

function streamingResponse(parts, cancelled, status = 200) {
  const encoder = new TextEncoder();
  let next = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (next < parts.length) controller.enqueue(encoder.encode(parts[next++]));
      else controller.close();
    },
    cancel() { cancelled.push(true); },
  }), { status });
}

const provider = { name: 'fixture', url: origin + '/v1/chat/completions', model: 'fixture-model', apiKey: offlineKey };
const port = { providers: [provider], order: () => [0], maxAttempts: 1, timeoutMs: 12000,
  markActive() {}, log() {}, logUsage() {}, onExhausted(error) { throw error; } };
const messages = [{ role: 'user', content: '合成输入。' }];

test('SSE 整帧及累计超限均放弃候选，已收到的内容没有发出', async () => {
  for (const [limits, parts, errorLabel] of [
    [{ responseBytes: 4096, streamFrameBytes: 100 }, [firstDelta, ':'.repeat(60) + '\n', ':'.repeat(60) + '\n', success], '单帧'],
    [{ responseBytes: 160, streamFrameBytes: 100 }, [firstDelta, ':'.repeat(55) + '\r\n\r\n', ':'.repeat(55) + '\n\n', success], '正文'],
  ]) {
    const cancelled = [];
    const pushed = [];
    const outbound = createModelOutbound(limits, { fetch: async () => streamingResponse(parts, cancelled) });
    await assert.rejects(withModelOutbound(outbound, () => streamChat(messages, undefined, delta => pushed.push(delta), null, {}, port)),
      { code: 'MODEL_RESPONSE_TOO_LARGE', providerFailure: true, message: new RegExp(errorLabel, 'u') });
    assert.deepEqual(pushed, []);
    assert.deepEqual(cancelled, [true]);
  }
  const outbound = createModelOutbound({ streamFrameBytes: 100 }, {
    fetch: async () => streamingResponse([firstDelta.slice(0, -3), firstDelta.slice(-3), success], []),
  });
  const result = await withModelOutbound(outbound, () => streamChat(messages, undefined, () => {}, null, {}, port));
  assert.equal(result.choices[0].message.content, '合成');
});

test('JSON 回合的 SSE 兜底也拒绝单帧超限', async () => {
  const usage = 'data: {"usage":{"total_tokens":5}}\n\n';
  const oversized = `data: ${JSON.stringify({ choices: [{ delta: { content: 'z'.repeat(256) }, finish_reason: 'stop' }] })}\n\n`;
  for (const parts of [[usage + oversized], [usage, oversized]]) {
    const outbound = createModelOutbound({ responseBytes: 1024, streamFrameBytes: 200 }, {
      fetch: async () => streamingResponse(parts, []),
    });
    await assert.rejects(withModelOutbound(outbound, () => callChatChain(messages, undefined, null, {}, port)),
      { code: 'MODEL_RESPONSE_TOO_LARGE', providerFailure: true, message: /单帧/u });
  }
});

test('流式候选的上一帧用量与下一帧超限是否同块无关', async () => {
  const usage = 'data: {"usage":{"total_tokens":5}}\n\n';
  const oversized = `data: ${JSON.stringify({ choices: [{ delta: { content: 'z'.repeat(256) } }] })}\n\n`;
  for (const parts of [[usage + oversized], [usage, oversized]]) {
    const observed = [];
    const outbound = createModelOutbound({ responseBytes: 1024, streamFrameBytes: 200 }, {
      fetch: async () => streamingResponse(parts, []),
    });
    const candidatePort = { ...port, logUsage: value => observed.push(value?.total_tokens ?? null) };
    await assert.rejects(withModelOutbound(outbound, () => streamChat(messages, undefined, assert.fail, null, {}, candidatePort)),
      { code: 'MODEL_RESPONSE_TOO_LARGE', providerFailure: true });
    assert.deepEqual(observed, [5]);
  }
});

test('签名识别与错误消费共读有界正文，JSON 和流式错误均取消超限读取', async () => {
  for (const run of [() => callChatChain(messages, undefined, null, {}, port),
    () => streamChat(messages, undefined, assert.fail, null, {}, port)]) {
    const cancelled = [];
    let count = 0;
    const outbound = createModelOutbound({ errorBytes: 12 }, { fetch: async () => {
      count++;
      const response = streamingResponse(['{"error":', ' '.repeat(40), '{"message":"样本"}}', ' '], cancelled, 400);
      response.clone = () => assert.fail('错误正文不应复制');
      return response;
    } });
    await assert.rejects(withModelOutbound(outbound, run), { code: 'MODEL_RESPONSE_TOO_LARGE', providerFailure: true });
    assert.equal(count, 1);
    assert.deepEqual(cancelled, [true]);
  }
});

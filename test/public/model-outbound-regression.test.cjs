// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { installPeer } = require('../helpers/model-outbound-peer.cjs');
const { defaultVerifier } = require('../../providers/routing/station-library/default-verifier.js');
const { createStationLibrary } = require('../../providers/routing/station-library/index.js');
const { callChatChain } = require('../../providers/openai-compatible/provider-chat-json.js');

const credential = 'offline-fixture-credential';

function chat(url) {
  return callChatChain([{ role: 'user', content: '合成输入。' }], undefined, null, {}, {
    providers: [{ name: 'fixture', model: 'fixture-model', apiKey: credential, url }],
    order: () => [0], maxAttempts: 1, timeoutMs: 12000, markActive() {}, log() {}, onExhausted(error) { throw error; },
  });
}

test('验证前拒绝敏感字面地址，传输端口保持未调用', async t => {
  const sent = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [{ id: 'fixture-model' }] }));
  const result = await defaultVerifier.verify({ baseUrl: 'http://127.0.0.1/v1', apiKey: credential });
  assert.equal(result.ok, false);
  assert.equal(sent.mock.callCount(), 0);
});

test('来源变更需要显式密钥，同源路径继续用原密钥且失败时保留原验证', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'model-origin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const probes = [];
  const library = createStationLibrary({ root, verifier: { async verify(input) {
    probes.push([input.baseUrl, input.apiKey]);
    return input.baseUrl.includes('/changed/') ? { ok: false, error: { kind: 'auth' } } : {
      ok: true, method: 'models', models: ['fixture-model'], at: '2026-01-01T00:00:00.000Z',
    };
  } } });
  const { station } = await library.add({ label: 'Fixture', baseUrl: 'https://one.fixture.invalid', apiKey: credential });
  const before = library.list();
  await assert.rejects(library.update(station.id, { baseUrl: 'https://two.fixture.invalid' }), { code: 'invalid', field: 'apiKey' });
  assert.deepEqual(library.list(), before);
  assert.equal(probes.length, 1);

  const same = await library.update(station.id, { baseUrl: 'https://ONE.fixture.invalid:443/changed' });
  assert.deepEqual(probes.at(-1), ['https://one.fixture.invalid/changed/v1', credential]);
  assert.deepEqual(same.verification.error, { kind: 'auth' });
  assert.deepEqual(same.station, station);
  assert.deepEqual(library.list(), before);
  const nextKey = credential + '-replacement';
  const next = await library.update(station.id, { baseUrl: 'https://two.fixture.invalid', apiKey: nextKey });
  assert.deepEqual(probes.at(-1), ['https://two.fixture.invalid/v1', nextKey]);
  assert.equal(next.station.status, 'ok');
});

test('公开回合接受同源跳转，跨源跳转在第二次建连前报错', async t => {
  const connected = installPeer(t);
  const origin = 'http://first.fixture.invalid';
  const same = await chat(origin + '/within/path');
  assert.equal(same.choices[0].message.content, '合成回包。');
  assert.deepEqual(same.wire.slice(0, 2), ['POST', '/echo']);
  await assert.rejects(chat(origin + '/across'), { code: 'MODEL_REDIRECT_BLOCKED', providerFailure: true });
  assert.equal(connected.length, 3);
  assert(connected.every(host => host === 'first.fixture.invalid'));
});

test('公开回合的默认预算拒绝超大的合成 JSON 正文', async t => {
  const chunk = Buffer.alloc(1024 * 1024, 32);
  const answer = Buffer.from('{"choices":[{"message":{"content":"合成"}}]}');
  let step = 0;
  let cancelled = false;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    pull(controller) {
      step++;
      if (step === 1) controller.enqueue(answer);
      else if (step <= 35) controller.enqueue(chunk);
      else controller.close();
    },
    cancel() { cancelled = true; },
  })));
  await assert.rejects(chat('https://station.fixture.invalid/v1/chat/completions'), {
    code: 'MODEL_RESPONSE_TOO_LARGE', providerFailure: true,
  });
  assert.equal(cancelled, true);
});

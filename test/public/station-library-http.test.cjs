// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { test } = require('node:test');
const { normalizeBaseUrl } = require('../../providers/routing/station-library/address.js');
const { defaultVerifier, createDefaultVerifier } = require('../../providers/routing/station-library/default-verifier.js');
const { createModelOutbound } = require('../../core/transport/model-outbound.js');

const { fixtureResponse, fixtureCredential } = require('../../apps/scripts/fixtures/openai-model-api.cjs');

async function checkScenarios(origin, requests, outbound) {
  for (const [scenario, probe, kind, status] of [
    ['models', 'unused-probe', null],
    ['auth', undefined, 'auth', 401],
    ['fallback', 'probe-one', null],
    ['fallback', undefined, 'needs_probe_model', 404],
    ['empty', 'probe-one', null],
    ['empty', undefined, 'needs_probe_model', 200],
    ['broken', undefined, 'bad_response', 200],
    ['busy', undefined, 'rate_limited', 429],
    ['timeout', undefined, 'timeout'],
  ]) {
    const start = requests.length;
    const verifier = scenario === 'timeout' || outbound
      ? createDefaultVerifier({ timeoutMs: scenario === 'timeout' ? 80 : undefined, outbound }) : defaultVerifier;
    const result = await verifier.verify({ baseUrl: origin + '/' + scenario + '/v1', apiKey: fixtureCredential,
      probeModel: probe, apiStyle: 'openai-chat' });
    const usesProbe = ['fallback', 'empty'].includes(scenario) && probe;
    assert(!JSON.stringify(result).includes(fixtureCredential));
    assert.equal(result.ok, kind === null, scenario);
    if (kind) {
      assert.deepEqual(result.error, { kind, ...(status === undefined ? {} : { status }) });
      assert.equal(result.method, null);
    } else {
      assert.deepEqual(result.models, usesProbe ? [probe] : ['model-one', 'model-two']);
      assert.equal(result.method, usesProbe ? 'tiny-request' : 'models');
    }
    const seen = requests.slice(start);
    if (scenario === 'timeout') continue;
    assert.deepEqual(seen.map(({ url, method }) => [url, method]), usesProbe
      ? [['/' + scenario + '/v1/models', 'GET'], ['/' + scenario + '/v1/chat/completions', 'POST']]
      : [['/' + scenario + '/v1/models', 'GET']]);
    assert(seen.every(({ authorized }) => authorized));
    if (seen.length === 2) {
      const tiny = JSON.parse(seen[1].body);
      assert.equal(tiny.model, probe);
      assert.equal(tiny.max_tokens, 1);
      assert.equal(tiny.messages.length, 1);
      assert(tiny.messages[0].content.length <= 8);
    }
  }
}

test('四种地址写法得到同一模型接口基址', () => {
  for (const suffix of ['', '/', '/v1', '/v1/']) {
    assert.equal(normalizeBaseUrl('http://127.0.0.1:8800' + suffix), 'http://127.0.0.1:8800/v1');
  }
  assert.equal(normalizeBaseUrl('https://test.invalid/router/v1/chat/completions/'), 'https://test.invalid/router/v1');
  const withCredentials = new URL('https://test.invalid');
  withCredentials.username = 'fixture-user';
  withCredentials.password = 'fixture-password';
  assert.equal(normalizeBaseUrl(withCredentials.href), null);
});

test('默认验证器经内存传输跑完分类与请求次序，响应密钥不外泄', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.redirect, 'follow');
    const { pathname } = new URL(url);
    requests.push({ url: pathname, method: init.method || 'GET', body: init.body,
      authorized: init.headers.Authorization === 'Bearer ' + fixtureCredential });
    const result = fixtureResponse(pathname);
    if (!result) {
      const keepAlive = setTimeout(() => {}, 1000);
      try {
        await new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
      } finally {
        clearTimeout(keepAlive);
      }
    }
    return new Response(result[1], { status: result[0] });
  });
  await checkScenarios('https://station.fixture.invalid', requests);
});

test('显式放行 127.0.0.1 的 node:http 假站后跑完整验证请求', async (t) => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, method: req.method, body, authorized: req.headers.authorization === 'Bearer ' + fixtureCredential });
    const result = fixtureResponse(req.url);
    if (result) res.writeHead(result[0], { 'Content-Type': 'application/json' }).end(result[1]);
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
  } catch (error) {
    if (!['EACCES', 'EPERM'].includes(error.code)) throw error;
    t.skip('当前运行环境拒绝监听 127.0.0.1：' + error.code);
    return;
  }
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  await checkScenarios('http://127.0.0.1:' + server.address().port, requests,
    createModelOutbound({ allowHosts: ['127.0.0.1'] }));
});

test('验证器限制解码后响应字节，超限即取消读取', async t => {
  const limit = 1024 * 1024;
  const start = Buffer.from('{"data":[{"id":"model-one"}],"padding":"');
  const end = Buffer.from('"}');
  const size = limit - start.length - end.length;
  let pieces = [];
  let cancelled = false;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    pull(controller) {
      if (pieces.length) controller.enqueue(pieces.shift());
      else controller.close();
    },
    cancel() { cancelled = true; },
  })));
  const input = { baseUrl: 'https://station.fixture.invalid/v1', apiKey: fixtureCredential };
  pieces = [start, Buffer.alloc(size, 32), end];
  assert.equal((await defaultVerifier.verify(input)).ok, true);
  pieces = [start, Buffer.alloc(size + 1, 32), end, Buffer.alloc(16, 32)];
  assert.deepEqual((await defaultVerifier.verify(input)).error, { kind: 'bad_response', status: 200 });
  assert.equal(cancelled, true);
});

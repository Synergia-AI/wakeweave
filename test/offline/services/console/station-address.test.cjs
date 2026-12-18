// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { installConsoleDom } = require('../../../helpers/console-dom.cjs');
const { createRoutingPorts } = require('../../../../services/console/server/routing-ports.cjs');
const { createStationLibrary } = require('../../../../providers/routing/station-library/index.js');
const { createDefaultVerifier } = require('../../../../providers/routing/station-library/default-verifier.js');
const zh = require('../../../../services/console/web/i18n/zh-CN.json');
const en = require('../../../../services/console/web/i18n/en.json');

test('无可用模型清单时聚焦单 token 入口，依据实际探测区分通过和拒绝', async t => {
  const { stationContent } = await import('../../../../services/console/web/pages/stations.js');
  const { createTranslator } = await import('../../../../services/console/web/i18n.js');
  for (const [listStatus, kind, tinyStatus, hint] of [
    [200, 'bad_response', 200, 'station.probeNeeded'],
    [403, 'auth', 401, 'station.probeListAccess'],
    [403, 'auth', 200, 'station.probeListAccess'],
  ]) {
    await t.test(`清单 ${listStatus}，探测 ${tinyStatus}`, async sub => {
      const root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'station-probe-'));
      sub.after(() => root.remove());
      const requests = [];
      const verifier = createDefaultVerifier({ outbound: {
        readJson: response => response.json(),
        async request(url, init) {
          requests.push([new URL(url).pathname, init.method || 'GET', init.body]);
          if (url.endsWith('/models')) return new Response('{', { status: listStatus });
          if (tinyStatus === 401) return new Response(null, { status: 401 });
          return Response.json({ choices: [{ message: { content: 'x' } }] });
        },
      } });
      const { stations } = createRoutingPorts({ stations: createStationLibrary({ root: root.path, verifier }) });
      const dom = installConsoleDom(sub);
      const t = createTranslator(en);
      let added;
      const api = { async request(route, { method, body } = {}) {
        if (route === '/stations' && !method) return stations.list();
        if (route === '/stations') return added = await stations.add(body);
        return stations.verify(added.station.id, body);
      } };
      dom.main.append(await stationContent({ api, t }));
      const add = dom.control('form');
      add.reset = () => {};
      const values = ['Demo', 'https://api.example.invalid/v1', 'synthetic-probe-key'];
      add.children[0].children.slice(0, values.length).forEach((label, i) => { label.children[1].value = values[i]; });
      await dom.submit(add);
      assert.equal(added.verification.error.kind, kind);
      assert.equal(added.verification.needsProbeModel, true);
      await dom.waitFor('p', en[hint]);
      const model = dom.control('input', dom.control('ul'));
      assert.equal(dom.document.activeElement, model);
      model.value = 'example-model';
      await dom.submit(dom.control('form', dom.control('ul')));
      await dom.waitFor('p', en[tinyStatus === 200 ? 'station.verified' : 'station.reason.auth']);
      assert.deepEqual(requests.map(([url, method]) => [url, method]), [
        ['/v1/models', 'GET'], ['/v1/models', 'GET'], ['/v1/chat/completions', 'POST'],
      ]);
      assert.equal(JSON.parse(requests[2][2]).max_tokens, 1);
      const [station] = stations.list().stations;
      assert.equal(station.status, tinyStatus === 200 ? 'ok' : 'failed');
    });
  }
});

for (const [locale, messages, copy] of [
  ['zh-CN', zh, { edit: '改地址', address: '接口地址', key: 'API 密钥', cancel: '取消' }],
  ['en', en, { edit: 'Change address', address: 'API address', key: 'API key', cancel: 'Cancel' }],
]) {
  test(`线路库地址表单按来源要求密钥，验证失败可在原表单重试（${locale}）`, async t => {
    const { stationContent } = await import('../../../../services/console/web/pages/stations.js');
    const { createTranslator } = await import('../../../../services/console/web/i18n.js');
    const translate = createTranslator(messages);
    const dom = installConsoleDom(t);
    let saved = { id: 'demo', label: 'Demo', baseUrl: 'https://api.example.invalid/v1',
      source: 'library', status: 'ok', models: ['model-a'] };
    const builtin = { ...saved, id: 'builtin', source: 'builtin' };
    const calls = [];
    const api = { async request(route, options) {
      if (route === '/stations') return { stations: [saved, builtin] };
      assert.equal(route, '/stations/demo');
      calls.push(options);
      if (calls.length === 2) throw { code: 'verify_failed', details: { needsProbeModel: true } };
      if (calls.length === 3) {
        return { station: saved, verification: { ok: false, error: { kind: 'auth' } } };
      }
      const tiny = Boolean(options.body.probeModel);
      const verification = { ok: true, method: tiny ? 'tiny-request' : 'models' };
      saved = { ...saved, baseUrl: options.body.baseUrl, verification };
      return { station: saved, verification };
    } };
    dom.main.append(await stationContent({ api, t: translate }));
    const row = () => dom.control('ul').children[0];
    assert.ok(!dom.control('ul').children[1].textContent.includes(copy.edit));

    const edit = await dom.waitFor('button', copy.edit);
    await dom.click(copy.edit);
    assert.ok(row().textContent.includes(copy.address));
    assert.ok(row().textContent.includes(copy.key));
    await dom.click(copy.cancel);
    assert.equal(dom.document.activeElement, edit);
    await dom.click(copy.edit);

    const form = () => dom.control('form', row());
    const inputs = () => form().children[0].children.map(label => dom.control('input', label));
    let [address, key, model] = inputs();
    const keyField = () => form().children[0].children[1];
    function change(value) {
      address.value = value;
      address.listeners.input();
    }

    assert.equal(address.value, saved.baseUrl);
    assert.equal(dom.document.activeElement, address);
    assert.equal(keyField().hidden, true);
    assert.equal(key.required, false);
    assert.equal(key.disabled, true);
    const sameOrigin = 'https://API.example.invalid:443/other/v1';
    change(sameOrigin);
    await dom.submit(form());
    assert.deepEqual(calls[0], { method: 'PATCH', body: { baseUrl: sameOrigin } });
    assert.equal(dom.document.activeElement, await dom.waitFor('button', copy.edit));

    await dom.click(copy.edit);
    [address, key, model] = inputs();
    change('http://api.example.invalid/v1');
    assert.equal(key.required, true);
    key.value = 'fixture-for-other-scheme';
    change('https://api.example.invalid:8443/v1');
    assert.equal(key.required, true);
    assert.equal(key.value, '');
    const newOrigin = 'https://other.example.invalid/v1';
    const nextKey = 'fixture-new-address-key';
    const rejectedKey = 'fixture-rejected-key';
    change(newOrigin);
    assert.equal(keyField().hidden, false);
    assert.equal(key.disabled, false);
    await dom.submit(form());
    assert.equal(calls.length, 1);
    assert.equal(dom.document.activeElement, key);

    key.value = nextKey;
    await dom.submit(form());
    assert.equal(address.value, newOrigin);
    assert.equal(key.value, '');
    assert.equal(model.required, true);
    assert.equal(dom.document.activeElement, model);
    assert.match(row().textContent, /API\.example\.invalid:443\/other\/v1/);
    assert.ok(dom.main.textContent.includes(translate('station.probeNeeded')));

    key.value = rejectedKey;
    model.value = 'model-a';
    await dom.submit(form());
    assert.equal(key.value, '');
    assert.ok(dom.main.textContent.includes(translate('station.reason.auth')));
    assert.equal(model.value, 'model-a');
    key.value = nextKey;
    await dom.submit(form());
    assert.deepEqual(calls.slice(1), [
      { method: 'PATCH', body: { baseUrl: newOrigin, apiKey: nextKey } },
      { method: 'PATCH', body: { baseUrl: newOrigin, apiKey: rejectedKey, probeModel: 'model-a' } },
      { method: 'PATCH', body: { baseUrl: newOrigin, apiKey: nextKey, probeModel: 'model-a' } },
    ]);
    assert.ok(row().textContent.includes(newOrigin));
    assert.ok(dom.main.textContent.includes(translate('station.verified')));
  });
}

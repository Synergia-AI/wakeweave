// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const zh = require('../../../../services/console/web/i18n/zh-CN.json');
const en = require('../../../../services/console/web/i18n/en.json');

test('双语键、插值参数和语言选择一致', async () => {
  const { createTranslator, selectLocale } = await import('../../../../services/console/web/i18n.js');
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  for (const key of Object.keys(zh)) {
    const holes = text => (text.match(/\{\w+\}/g) ?? []).sort();
    assert.deepEqual(holes(zh[key]), holes(en[key]), key);
    assert.ok(zh[key].trim() && en[key].trim(), key);
  }
  assert.equal(selectLocale('en', 'zh-TW'), 'en');
  assert.equal(selectLocale(null, 'zh-TW'), 'zh-CN');
  assert.equal(selectLocale(null, 'es-MX'), 'en');
  assert.equal(createTranslator(en)('error.retry', { seconds: 5 }), 'Wait 5 seconds before trying again.');
});

test('客户端附带 CSRF，只按错误码翻译，401 请求登录', async () => {
  const { createApi, errorText } = await import('../../../../services/console/web/api.js');
  const { createTranslator } = await import('../../../../services/console/web/i18n.js');
  const { resolveRoute } = await import('../../../../services/console/web/router.js');
  const t = createTranslator(en);
  const calls = [];
  let authRoute;
  const responses = [
    Response.json({ csrfToken: 'demo-csrf' }),
    Response.json({ error: { code: 'rate_limited', message: 'ignore this', details: { retryAfterSec: 4 } } }, { status: 429 }),
    Response.json({ error: { code: 'in_use', message: 'ignore this', details: { usedBy: ['group', 'main', 'unknown'] } } }, { status: 409 }),
    new Response('Unauthorized', { status: 401 }),
    new Response(null, { status: 204 }),
    Response.json({ error: { code: 'internal', message: 'do not copy this' } }, { status: 500 }),
    new TypeError('network exception'),
  ];
  const api = createApi({
    fetcher(path, options) {
      calls.push({ path, options });
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return response;
    },
    onUnauthorized() { authRoute = resolveRoute('#stations', { authenticated: false, passwordSet: true }); },
  });
  await api.request('/session');
  await assert.rejects(api.request('/auth/login', { method: 'POST', body: { password: 'demo' } }),
    error => errorText(error, t) === 'Wait 4 seconds before trying again.');
  assert.deepEqual(calls[1], { path: '/api/v1/auth/login', options: {
    method: 'POST', cache: 'no-store', credentials: 'same-origin',
    headers: { Accept: 'application/json', 'X-Console-CSRF': 'demo-csrf', 'Content-Type': 'application/json' },
    body: '{"password":"demo"}',
  } });
  await assert.rejects(api.request('/stations/demo', { method: 'DELETE' }),
    error => errorText(error, t) === 'Remove this station from these chains before deleting it: Main chain, Group chat chain.');
  await assert.rejects(api.request('/stations'), { code: 'unauthenticated' });
  assert.equal(authRoute, 'login');
  assert.equal(calls[3].options.headers['X-Console-CSRF'], undefined);
  await api.request('/auth/logout', { method: 'POST' });
  assert.equal(calls[4].options.headers['X-Console-CSRF'], '');
  await assert.rejects(api.request('/session'), error => errorText(error, t) === en['error.internal']);
  await assert.rejects(api.request('/session'), { code: 'network' });
});

test('路由按领取、登录及安装状态分流', async () => {
  const { resolveRoute } = await import('../../../../services/console/web/router.js');
  assert.equal(resolveRoute('#chains', { passwordSet: false }), 'claim');
  assert.equal(resolveRoute('#claim', { passwordSet: true, authenticated: false }), 'login');
  for (const route of ['setup', 'stations', 'chains', 'persona', 'status', 'agy']) {
    assert.equal(resolveRoute(`#${route}`, { passwordSet: true, authenticated: true }), route);
  }
  assert.equal(resolveRoute('#unknown', { passwordSet: true, authenticated: true }), 'setup');
  assert.equal(resolveRoute('#login', { passwordSet: true, authenticated: true, setupComplete: true }), 'status');
  const admin = { passwordSet: true, authenticated: true, setupComplete: true };
  assert.equal(resolveRoute('#botLimits', admin), 'status');
  assert.equal(resolveRoute('#botLimits', { ...admin, botLimitsEnabled: true }), 'botLimits');
});

test('节拍页提交清空和不限，并在冲突后显示最新表', async t => {
  const { botLimitsPage } = await import('../../../../services/console/web/pages/bot-limits.js');
  const { createTranslator } = await import('../../../../services/console/web/i18n.js');
  function element(tag) {
    return {
      tag, children: [], attrs: {}, listeners: {}, value: '', textContent: '',
      setAttribute(name, value) {
        this.attrs[name] = String(value);
        if (name === 'value') this.value = String(value);
      },
      append(...children) { this.children.push(...children); },
      prepend(child) { this.children.unshift(child); },
      replaceChildren(...children) { this.children = children; },
      addEventListener(name, listener) { this.listeners[name] = listener; },
      reportValidity: () => true,
      focus() {},
      get valueAsNumber() { return Number(this.value); },
    };
  }
  function find(root, match) {
    if (typeof root !== 'object') return [];
    return [...(match(root) ? [root] : []), ...root.children.flatMap(child => find(child, match))];
  }
  const original = globalThis.document;
  globalThis.document = { createElement: element };
  t.after(() => { globalThis.document = original; });

  const source = { status: 'configured', person: 'agent', revision: 'first', maxLimit: 100,
    familyDefault: 4, people: { agent: { default: 3, groups: { 'example-room': 2 } } },
    groups: [{ chatId: 'example-room', title: '示例讨论区' }] };
  const latest = { ...source, revision: 'latest', familyDefault: 8 };
  const updated = { ...latest, revision: 'updated', familyDefault: null };
  const requests = [];
  const page = await botLimitsPage({ t: createTranslator(zh), api: {
    async request(route, options) {
      assert.equal(route, '/bot-limits');
      if (!options) return source;
      requests.push(options);
      if (requests.length === 1) throw Object.assign(new Error(), { code: 'bot_limits_conflict', details: { latest } });
      return updated;
    },
  } });
  assert.ok(find(page, item => item.children.includes(zh['botLimits.timing'])).length);
  const inputs = () => find(page, item => item.tag === 'input');
  function save() {
    const [form] = find(page, item => item.tag === 'form');
    return form.listeners.submit({ preventDefault() {} });
  }
  assert.deepEqual(inputs().map(input => input.value), ['4', '3', '2', '', '']);
  inputs()[2].value = '0';
  await save();
  assert.deepEqual(requests[0], { method: 'PATCH', body: { expectedRevision: 'first',
    changes: [{ person: 'agent', chatId: 'example-room', value: 0 }] } });
  assert.equal(inputs()[0].value, '8');
  assert.equal(find(page, item => item.attrs.role === 'alert')[0].textContent, zh['error.bot_limits_conflict']);
  inputs()[0].value = '';
  inputs()[3].value = 'extra-room';
  inputs()[4].value = '1';
  await save();
  assert.deepEqual(requests[1].body, { expectedRevision: 'latest',
    changes: [{ value: null }, { person: 'agent', chatId: 'extra-room', value: 1 }] });
  assert.equal(inputs()[0].value, '');
});

test('编辑链档位、切站清模型、仅选可用站并序列化约定载荷', async () => {
  const { availableStations, chainDraft, chainPayload, editTiers, stationModels, validateChains } =
    await import('../../../../services/console/web/state/chains.js');
  const stations = [
    { id: 'aa', status: 'ok', models: ['one'] },
    { id: 'bb', status: 'failed', models: ['two'] },
    { id: 'cc', status: 'unverified', models: ['three'] },
    { id: 'dd', status: 'ok', models: ['four'] },
  ];
  assert.deepEqual(availableStations(stations).map(item => item.id), ['aa', 'dd']);
  assert.deepEqual(stationModels(stations, 'bb'), []);
  assert.deepEqual(stationModels(stations, 'dd'), ['four']);
  const source = { revision: 2, main: [{ station: 'aa', model: 'one' }],
    group: { primary: { station: 'aa', model: 'one' }, fallback: [], slowTimeoutMs: 8000 },
    background: [] };
  const draft = chainDraft(source);
  const edit = (type, index, value) => { draft.main = editTiers(draft.main, { type, index, value }); };
  edit('add');
  assert.equal(validateChains(draft, stations), 'chain.invalidEntry');
  edit('station', 1, 'dd');
  edit('model', 1, 'four');
  edit('up', 1);
  assert.equal(draft.main[0].station, 'dd');
  edit('up', 0);
  assert.equal(draft.main[0].station, 'dd');
  edit('down', 0);
  assert.equal(draft.main[0].station, 'aa');
  edit('station', 1, 'aa');
  assert.deepEqual(draft.main[1], { station: 'aa', model: '' });
  edit('model', 1, 'one');
  assert.equal(validateChains(draft, stations), 'chain.duplicateEntry');
  edit('remove', 1);
  draft.fallback = [{ station: 'dd', model: 'four' }];
  draft.background = [{ station: 'aa', model: 'one', ignored: 'strip' }];
  draft.slowTimeoutMs = '8500';
  assert.equal(validateChains(draft, stations), null);
  assert.deepEqual(chainPayload(draft), {
    expectedRevision: 2, main: [{ station: 'aa', model: 'one' }],
    group: { primary: { station: 'aa', model: 'one' }, fallback: [{ station: 'dd', model: 'four' }], slowTimeoutMs: 8500 },
    background: [{ station: 'aa', model: 'one' }],
  });
  assert.deepEqual(source.group.fallback, []);
  draft.primary = [];
  assert.equal(chainPayload(draft).group.primary, null);
});

test('向导允许后退，保存完成后前进，AGY 可跳过', async () => {
  const { currentStep, moveStep, setupSteps, stepStatus } = await import('../../../../services/console/web/state/setup.js');
  const state = { steps: setupSteps.map(id => ({ id, status: 'todo' })), current: 'telegram' };
  assert.equal(currentStep(state), 'telegram');
  assert.equal(moveStep(state, 'telegram', 'next'), 'telegram');
  assert.equal(moveStep(state, 'telegram', 'back'), 'telegram');
  for (const [index, id] of setupSteps.slice(0, 4).entries()) {
    state.steps[index].status = 'done';
    assert.equal(moveStep(state, id, 'next'), setupSteps[index + 1]);
  }
  assert.equal(stepStatus(state, 'agy'), 'todo');
  assert.equal(moveStep(state, 'agy', 'next'), 'agy');
  state.steps[4].status = 'skipped';
  assert.equal(moveStep(state, 'agy', 'next'), 'finish');
  state.steps[4].status = 'done';
  assert.equal(moveStep(state, 'agy', 'next'), 'finish');
  assert.equal(moveStep(state, 'finish', 'back'), 'agy');
  assert.equal(moveStep(state, 'stations', 'back'), 'telegram');
});

test('AGY 登记状态约束输入与链接，并按 2、4、8、10 秒退避', async () => {
  const { acceptsCode, loginHref, pollDelay, shouldPoll } = await import('../../../../services/console/web/state/agy.js');
  const loginUrl = 'https://accounts.google.com/example';
  for (const state of ['starting', 'awaiting-code', 'verifying', 'done', 'failed', 'expired', 'cancelled']) {
    assert.ok(en[`agy.state.${state}`], state);
    assert.equal(shouldPoll({ state }), ['starting', 'awaiting-code', 'verifying'].includes(state));
    assert.equal(acceptsCode({ state }), state === 'awaiting-code');
    assert.equal(loginHref({ state, loginUrl }), state === 'awaiting-code' ? loginUrl : null);
  }
  assert.equal(shouldPoll(null), false);
  for (const url of ['javascript:alert(1)', 'https://accounts.google.com.evil.invalid/', 'https://accounts.google.com/\\example']) {
    assert.equal(loginHref({ state: 'awaiting-code', loginUrl: url }), null);
  }
  let delay = 0;
  for (const expected of [2000, 4000, 8000, 10000, 10000]) {
    delay = pollDelay(delay);
    assert.equal(delay, expected);
  }
  assert.equal(pollDelay(delay, true), 2000);
});

test('切号需要对同一账号确认，改选账号会重新等待确认', async () => {
  const { switchIntent } = await import('../../../../services/console/web/state/agy.js');
  const first = switchIntent(null, 'acct2');
  assert.deepEqual(first, { armed: 'acct2', accountId: null });
  const second = switchIntent(first.armed, 'acct3');
  assert.deepEqual(second, { armed: 'acct3', accountId: null });
  assert.deepEqual(switchIntent(second.armed, 'acct3'), { armed: null, accountId: 'acct3' });
  assert.deepEqual(switchIntent(null, 'acct3'), second);
});

test('验证状态可从 422 定位已保存的站点，并拒绝显示不合规格的密钥尾号', async () => {
  const { beginVerification, findAddedStation, keyHint, verificationResult } =
    await import('../../../../services/console/web/state/stations.js');
  const station = { id: 'demo', label: 'Demo', source: 'library' };
  assert.deepEqual(beginVerification(), { phase: 'verifying' });
  assert.deepEqual(verificationResult({ station, verification: { ok: true } }), { phase: 'success', station });
  assert.equal(verificationResult({ station, verification: { ok: false, error: { kind: 'auth' } } }).kind, 'auth');
  assert.equal(verificationResult({ station, verification: { ok: false } }).phase, 'failed');
  assert.equal(verificationResult({}, { details: { needsProbeModel: true } }).phase, 'needs_probe_model');
  assert.equal(findAddedStation([], [station], ' Demo '), station);
  assert.equal(findAddedStation([station], [station], 'Demo'), undefined);
  assert.equal(findAddedStation([], [station, { ...station, id: 'demo-2' }], 'Demo'), undefined);
  assert.equal(keyHint('…1234'), '…1234');
  assert.equal(keyHint('plaintext-key'), '');
});

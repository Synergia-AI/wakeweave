// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { test } = require('node:test');
const { ids } = require('../../helpers/fictional-cast.cjs');
const { createConsoleClient } = require('../../helpers/console-http.cjs');
const { fixture, api, authenticate, bytes, json, fakeToken, firstKey } = require('../../helpers/console-server-fixture.cjs');

function pause(t) {
  const { promise, resolve } = Promise.withResolvers();
  t.after(resolve);
  return { wait: () => promise, release: resolve };
}

async function connect(t, f, ports) {
  // 直接走 HTTP 请求处理器，让请求体和队列的微任务在 nextTurn 前排空。
  const client = await createConsoleClient(t, f.server(ports), { useLoopback: false });
  await authenticate(client, bytes(f.codeFile).trim());
  return client;
}

async function addStation(client) {
  const { station } = await api(client, 'POST', '/stations', {
    label: 'Alpha', baseUrl: 'https://alpha.example.invalid/v1', apiKey: firstKey,
  });
  return station.id;
}

function references(id) {
  const entry = { station: id, model: 'm-main' };
  return { main: [entry], group: { primary: entry, fallback: [], slowTimeoutMs: 9000 }, background: [entry] };
}

test('先查引用再删站时，同站三链写入须等删除提交', async t => {
  const f = fixture(t);
  const deletion = pause(t);
  const order = [];
  const client = await connect(t, f, { chains: {
    ...f.chains,
    async usedBy(id) {
      const result = f.chains.usedBy(id);
      order.push('检查引用');
      await deletion.wait();
      order.push('允许删除');
      return result;
    },
    set(body) {
      order.push('保存三链');
      return f.chains.set(body);
    },
  } });
  const id = await addStation(client);
  const removing = client.send('DELETE', `/stations/${id}`);
  await nextTurn();
  assert.deepEqual(order, ['检查引用']);
  const setting = client.send('PUT', '/chains', { body: { expectedRevision: 0, ...references(id) } });
  await nextTurn();
  assert.deepEqual(order, ['检查引用'], '删除占用队列时不得保存三链');

  deletion.release();
  const [removed, rejected] = await Promise.all([removing, setting]);
  assert.deepEqual(order, ['检查引用', '允许删除', '保存三链']);
  assert.deepEqual([removed.status, removed.body], [200, {}]);
  assert.deepEqual([rejected.status, rejected.body.error], [422, {
    code: 'invalid', message: 'Invalid input.', field: 'main',
  }]);
  assert.deepEqual(await api(client, 'GET', '/stations'), { revision: 2, stations: [] });
  assert.equal((await api(client, 'GET', '/chains')).revision, 0);
});

test('先保存同站三链时，删除须等三链提交后检查引用', async t => {
  const f = fixture(t);
  const writing = pause(t);
  const order = [];
  const client = await connect(t, f, { chains: {
    ...f.chains,
    async set(body) {
      order.push('收到三链');
      await writing.wait();
      order.push('保存三链');
      return f.chains.set(body);
    },
    usedBy(id) {
      order.push('检查引用');
      return f.chains.usedBy(id);
    },
  } });
  const id = await addStation(client);
  const entries = references(id);
  const setting = client.send('PUT', '/chains', { body: { expectedRevision: 0, ...entries } });
  await nextTurn();
  assert.deepEqual(order, ['收到三链']);
  const removing = client.send('DELETE', `/stations/${id}`);
  await nextTurn();
  assert.deepEqual(order, ['收到三链'], '三链占用队列时不得检查删除引用');

  writing.release();
  const [saved, rejected] = await Promise.all([setting, removing]);
  assert.deepEqual(order, ['收到三链', '保存三链', '检查引用']);
  assert.deepEqual([saved.status, saved.body], [200, { revision: 1 }]);
  assert.deepEqual([rejected.status, rejected.body.error], [409, {
    code: 'in_use', message: 'The station is in use.', details: { usedBy: ['main', 'group', 'background'] },
  }]);
  assert.deepEqual(await api(client, 'GET', '/chains'), { revision: 1, ...entries });
  assert.equal((await api(client, 'GET', '/stations')).stations[0].id, id);
});

test('向导等三链写毕再完成，完成后排队的写入看到已落盘的标记', async t => {
  const f = fixture(t);
  const writing = pause(t);
  const restarting = pause(t);
  const order = [];
  const result = { restarted: true };
  const wizard = path.join(f.root, 'console/wizard.json');
  const client = await connect(t, f, {
    chains: { ...f.chains, async set(body) {
      await writing.wait();
      order.push('保存三链');
      return f.chains.set(body);
    } },
    engine: { async restart() {
      order.push('开始重启');
      assert.equal(json(wizard).chains, true);
      await restarting.wait();
      order.push('完成重启');
      return result;
    } },
    agy: { read() {
      order.push('读取登记');
      assert.deepEqual(json(wizard).finish, result);
      return { state: 'done' };
    } },
  });
  await api(client, 'PUT', '/setup/telegram', { botToken: fakeToken, ownerId: ids.user01 });
  await api(client, 'PUT', '/persona/active', { id: 'example' });
  await api(client, 'POST', '/setup/agy', { skip: true });
  const id = await addStation(client);
  const setting = client.send('PUT', '/chains', { body: { expectedRevision: 0, ...references(id) } });
  await nextTurn();
  let finishResponse;
  const finishing = client.send('POST', '/setup/finish').then(response => { finishResponse = response; });
  await nextTurn();
  assert.equal(finishResponse, undefined, '完成请求须等三链写入');
  assert.equal((await api(client, 'GET', '/setup/state')).current, 'chains');
  assert.equal((await api(client, 'GET', '/session')).setupComplete, false);

  writing.release();
  const saved = await setting;
  assert.deepEqual([saved.status, saved.body], [200, { revision: 1 }]);
  await nextTurn();
  assert.deepEqual(order, ['保存三链', '开始重启']);
  const enrolling = client.send('POST', '/setup/agy', { body: { enrollmentId: 'e-0123456789abcdef' } });
  await nextTurn();
  assert.deepEqual(order, ['保存三链', '开始重启'], '重启占用队列时不得读取登记');
  assert.equal((await api(client, 'GET', '/setup/state')).current, 'finish');
  assert.equal((await api(client, 'GET', '/session')).setupComplete, false);

  restarting.release();
  const [, enrolled] = await Promise.all([finishing, enrolling]);
  assert.deepEqual([finishResponse.status, finishResponse.body], [200, result]);
  assert.deepEqual(order, ['保存三链', '开始重启', '完成重启', '读取登记']);
  assert.equal(enrolled.status, 200);
  const progress = await api(client, 'GET', '/setup/state');
  assert.deepEqual(enrolled.body, progress);
  assert.deepEqual(progress.steps.map(step => step.status), ['done', 'done', 'done', 'done', 'skipped', 'done']);
  assert.equal(progress.current, null);
  assert.equal((await api(client, 'GET', '/session')).setupComplete, true);
  assert.deepEqual(await api(client, 'POST', '/setup/finish'), result);
  assert.deepEqual(order, ['保存三链', '开始重启', '完成重启', '读取登记']);
});

test('队首请求异步失败后，已排队的三链写入照常执行', async t => {
  const f = fixture(t);
  const failing = pause(t);
  const order = [];
  const client = await connect(t, f, {
    stations: { ...f.stations, async verify() {
      order.push('开始验证');
      await failing.wait();
      order.push('验证失败');
      throw Object.assign(new Error('合成站点验证失败'), { code: 'verify_failed' });
    } },
    chains: { ...f.chains, set(body) {
      order.push('保存三链');
      return f.chains.set(body);
    } },
  });
  const id = await addStation(client);
  const verifying = client.send('POST', `/stations/${id}/verify`);
  await nextTurn();
  assert.deepEqual(order, ['开始验证']);
  const entries = references(id);
  const setting = client.send('PUT', '/chains', { body: { expectedRevision: 0, ...entries } });
  await nextTurn();
  assert.deepEqual(order, ['开始验证']);

  failing.release();
  const rejected = await verifying;
  assert.deepEqual([rejected.status, rejected.body.error], [422, { code: 'verify_failed', message: 'Verification failed.' }]);
  await nextTurn();
  assert.deepEqual(order, ['开始验证', '验证失败', '保存三链']);
  const saved = await setting;
  assert.deepEqual([saved.status, saved.body], [200, { revision: 1 }]);
  assert.deepEqual(await api(client, 'GET', '/chains'), { revision: 1, ...entries });
});

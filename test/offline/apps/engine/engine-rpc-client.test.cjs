// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const net = require('node:net');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { test } = require('node:test');
process.env.AGENT_PERSONA_PACK ??= 'example';
process.env.AGENT_DEPLOY_PROFILE ??= 'example';

const { createAgentEngineClient } = require('../../../../core/session/agent-engine-client.js');
const { memorySocket } = require('./engine-rpc-socket.cjs');
const { encodeFrame } = require('../../../../core/contracts/engine-jsonl.cjs');

test('重连收到较新实时事件后再次中断，继续用上一条已补到的游标', { timeout: 2000 }, async t => {
  const wires = [];
  t.mock.method(net, 'createConnection', () => {
    const wire = memorySocket();
    wires.push(wire);
    queueMicrotask(() => wire.socket.emit('connect'));
    return wire.socket;
  });
  const client = createAgentEngineClient({ socketPath: 'memory', reconnectDelayMs: 1, onEvent() {} });
  t.after(() => client.close());
  const incoming = (index, frame) => wires[index].socket.push(encodeFrame(frame));
  const status = eventReplayFrom => ({ type: 'status', recoverAskVersion: 1, eventReplayFrom });
  incoming(0, status(0));
  await client.ready;
  wires[0].socket.destroy();
  await nextTurn();
  const second = client.ready;
  while (!wires[1]) await new Promise(resolve => setTimeout(resolve, 1));
  incoming(1, status(2));
  await second;
  assert.deepEqual(wires[1].writes[0], { type: 'replay', lastEventId: 0 });
  incoming(1, { type: 'event', eventId: 3 });
  incoming(1, { type: 'event', eventId: 1 });
  await nextTurn();
  wires[1].socket.destroy();
  await nextTurn();
  const third = client.ready;
  while (!wires[2]) await new Promise(resolve => setTimeout(resolve, 1));
  incoming(2, status(3));
  await third;
  assert.deepEqual(wires[2].writes[0], { type: 'replay', lastEventId: 1 });
});

function clientFixture(t, options) {
  const wires = [];
  t.mock.method(net, 'createConnection', () => {
    const wire = memorySocket();
    wires.push(wire);
    queueMicrotask(() => wire.socket.emit('connect'));
    return wire.socket;
  });
  const client = createAgentEngineClient({ socketPath: 'memory', reconnectDelayMs: 1, ...options });
  t.after(() => client.close());
  return { async connect(status) {
    const index = wires.length - 1;
    if (index >= 0 && !wires[index].status) wires[index].status = true;
    else {
      wires[index].socket.destroy();
      while (!wires[index + 1]) await new Promise(resolve => setTimeout(resolve, 1));
      wires[index + 1].status = true;
    }
    const { socket, writes } = wires.at(-1);
    const send = frame => socket.push(encodeFrame(frame));
    send({ type: 'status', recoverAskVersion: 1, ...status });
    await client.ready;
    return { send, writes };
  } };
}

test('通知投递成功后同号帧被丢弃', async t => {
  const seen = [];
  const client = clientFixture(t, { onNotify: text => { seen.push(text); return true; } });
  const { send } = await client.connect();
  const notice = { type: 'notify', eventId: 4, at: 1, text: '同一份通知' };
  send(notice);
  await nextTurn();
  send(notice);
  await nextTurn();
  assert.deepEqual(seen, ['同一份通知']);
});

for (const outcome of [undefined, 'unknown']) {
  const label = outcome ? '结果未知' : '投递失败';
  test(`${label}后同号帧再投，再投成功后的第三份被丢弃`, async t => {
    const seen = [], logs = [];
    let calls = 0;
    const client = clientFixture(t, {
      log: line => logs.push(line),
      onNotify: text => {
        seen.push(text);
        calls++;
        if (calls === 1) {
          const error = new Error('合成投递失败');
          if (outcome) error.deliveryOutcome = outcome;
          throw error;
        }
        return true;
      },
    });
    const { send } = await client.connect();
    const notice = { type: 'notify', eventId: 4, at: 1, text: '同一份通知' };
    send(notice);
    await nextTurn();
    send(notice);
    await nextTurn();
    send(notice);
    await nextTurn();
    assert.deepEqual(seen, ['同一份通知', '同一份通知']);
    assert.equal(calls, 2);
    assert.ok(logs.some(line => line.includes(`delivery=${outcome ?? 'failed-or-unconfirmed'}`)));
    assert.ok(logs.some(line => line.includes('delivery unconfirmed')));
  });
}

for (const version of ['旧引擎', '新引擎']) {
  test(`新桥接${version}，第二次断线发生在补发完成前`, { timeout: 2000 }, async t => {
    const current = version === '新引擎';
    const status = through => current ? { eventReplayFrom: through, eventReplayVersion: 1 } : {};
    const notice = eventId => ({ type: 'notify', eventId, at: eventId, text: String(eventId) });
    const notifications = [];
    const client = clientFixture(t, { onNotify: text => notifications.push(text) });
    const first = await client.connect(status(0));
    first.send(notice(1));
    await nextTurn();
    const second = await client.connect(status(3));
    second.send(notice(4));
    second.send(notice(2));
    await nextTurn();
    const third = await client.connect(status(4));
    const [replay] = third.writes;
    for (const id of [2, 3, 4]) {
      if (id > replay.lastEventId) third.send(notice(id));
    }
    if (current) third.send({ type: 'replay_done', from: replay.lastEventId, through: 4, missing: [] });
    await nextTurn();
    assert.equal(second.writes[0].lastEventId, 1);
    assert.equal(replay.lastEventId, 2);
    assert.deepEqual(notifications, ['1', '4', '2', '3']);
  });
}

test('补发缺号记下实际跨过的区间和握手末号，游标继续推进', { timeout: 2000 }, async t => {
  const logs = [];
  const client = clientFixture(t, { log: line => logs.push(line) });
  const first = await client.connect({ eventReplayFrom: 1, eventReplayVersion: 1 });
  const second = await client.connect({ eventReplayFrom: 5, eventReplayVersion: 1 });
  second.send({ type: 'event', eventId: 3 });
  second.send({ type: 'event', eventId: 5 });
  second.send({ type: 'replay_done', from: 1, through: 5, missing: [[2, 4]] });
  await nextTurn();
  const third = await client.connect({ eventReplayFrom: 5, eventReplayVersion: 1 });
  assert.deepEqual(first.writes, []);
  assert.equal(third.writes[0].lastEventId, 5);
  assert.deepEqual(logs, ['[engine-replay] from=1 through=5 missing=[[2,2],[4,4]]']);
});

test('旧引擎无游标后切到新引擎，第三次连接沿用可信起点', { timeout: 2000 }, async t => {
  const notifications = [];
  const client = clientFixture(t, { onNotify: text => notifications.push(text) });
  await client.connect();
  const second = await client.connect({ eventReplayFrom: 3 });
  assert.deepEqual(second.writes, []);
  const third = await client.connect({ eventReplayFrom: 4 });
  const [{ lastEventId }] = third.writes;
  for (const [eventId, text] of [[2, '启动前通知'], [4, '切换后通知']]) {
    if (eventId > lastEventId) third.send({ type: 'notify', eventId, at: eventId, text });
  }
  await nextTurn();
  assert.deepEqual(notifications, ['切换后通知']);
  assert.equal(lastEventId, 3);
});

test('补发完成可越过落盘缺号，降级到旧引擎仍沿用同一游标', { timeout: 2000 }, async t => {
  const observed = [];
  const client = clientFixture(t, { onEvent: frame => observed.push(frame.eventId) });
  const one = await client.connect({ eventReplayFrom: 0 });
  one.send({ type: 'event', eventId: 1 });
  await nextTurn();
  const two = await client.connect({ eventReplayFrom: 3, eventReplayVersion: 1 });
  two.send({ type: 'event', eventId: 4 });
  two.send({ type: 'event', eventId: 2 });
  two.send({ type: 'replay_done', from: 1, through: 3, missing: [[3, 3]] });
  await nextTurn();
  const three = await client.connect();
  assert.deepEqual(three.writes[0], { type: 'replay', lastEventId: 4 });
  assert.deepEqual(two.writes[0], { type: 'replay', lastEventId: 1, throughEventId: 3 });
  assert.deepEqual(observed, [1, 4, 2]);
});

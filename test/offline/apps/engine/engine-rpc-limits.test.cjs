// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Duplex } = require('node:stream');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { test } = require('node:test');
process.env.AGENT_PERSONA_PACK ??= 'example';
process.env.AGENT_DEPLOY_PROFILE ??= 'example';

const { createAgentEngineDaemon } = require('../../../../apps/engine/agent-engine.js');
const { createEngineConnection } = require('../../../../apps/engine/agent-engine-connection.js');
const { memorySocket } = require('./engine-rpc-socket.cjs');
const { encodeFrame } = require('../../../../core/contracts/engine-jsonl.cjs');

async function daemonFixture(t, rpcLimits, extraEngine = {}) {
  const root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'engine-rpc-contract-'));
  let accept;
  t.mock.method(net, 'createServer', listener => {
    accept = listener;
    const server = new EventEmitter();
    server.listen = () => queueMicrotask(() => server.emit('listening'));
    server.close = () => {};
    return server;
  });
  const logs = [];
  const eventLogPath = path.join(root.path, 'events');
  const daemon = createAgentEngineDaemon({
    socketPath: path.join(root.path, 'socket'), eventLogPath,
    rpcLimits, log: line => logs.push(line),
    engine: { isTripped: () => false, close() {}, describeModels: () => ({ fixture: '合成' }), ...extraEngine },
  });
  t.after(() => { daemon.close(); root.remove(); });
  await daemon.ready;
  return { daemon, logs, eventLogPath, connect(highWaterMark) {
    const wire = memorySocket(highWaterMark);
    accept(wire.socket);
    return wire;
  } };
}

test('达到连接上限时下一连接明确关闭，旧连接结束后释放名额', async t => {
  const { connect, logs } = await daemonFixture(t, { maxClients: 2 });
  const one = connect(), two = connect(), refused = connect();
  assert.equal(one.writes[0].type, 'status');
  assert.equal(two.writes[0].type, 'status');
  assert.equal(refused.socket.destroyed, true);
  assert.match(logs.at(-1), /拒绝连接.*2/);
  one.socket.destroy();
  await nextTurn();
  assert.equal(connect().writes[0].type, 'status');
});

test('损坏通知账代仍完成握手和普通 RPC，保留现有高水位', async t => {
  const { connect, eventLogPath, logs } = await daemonFixture(t);
  const { ledgerPath, outboxPath, outboxName } = require('../../../../core/session/agent-delivery-checkpoint-file.cjs');
  fs.writeFileSync(ledgerPath(eventLogPath), 'invalid\n');
  fs.mkdirSync(outboxPath(eventLogPath));
  const row = { ledgerId: '10000000-0000-0000-0000-000000000000', eventId: 7, witness: 'a'.repeat(64) };
  fs.writeFileSync(path.join(outboxPath(eventLogPath), outboxName(row)), '{');
  const { socket, writes } = connect();
  assert.equal(writes[0]?.notificationStatus, 'unavailable');
  assert.equal(writes[0]?.eventReplayFrom, 7);
  socket.push(encodeFrame({ type: 'request', requestId: 'normal', op: 'describe_models', source: 'terminal',
    context: { source: 'terminal', trustZone: 'terminal' } }));
  await nextTurn();
  assert.deepEqual(writes.at(-1), { type: 'response', requestId: 'normal', ok: true, fixture: '合成' });
  assert.ok(logs.some(line => line.includes('通知状态不可用')));
});

test('分片的 UTF-8 请求在字节限额内完整分派，超限帧关闭该连接', async t => {
  const request = { type: 'request', requestId: 'describe', op: 'describe_models', source: 'terminal',
    context: { source: 'terminal', trustZone: 'terminal' }, payload: { label: '合成' } };
  const bytes = Buffer.from(encodeFrame(request));
  const { connect, logs } = await daemonFixture(t, { maxRequestBytes: bytes.length - 1 });
  const good = connect();
  const split = bytes.indexOf(Buffer.from('合')) + 1;
  good.socket.push(bytes.subarray(0, split));
  await nextTurn();
  assert.equal(good.writes.length, 1);
  good.socket.push(bytes.subarray(split));
  await nextTurn();
  assert.deepEqual(good.writes.at(-1), { type: 'response', requestId: 'describe', ok: true, fixture: '合成' });
  const refused = connect();
  const adjacent = Buffer.from(encodeFrame({ ...request, requestId: 'describe2' }));
  refused.socket.push(adjacent);
  await nextTurn();
  assert.equal(refused.socket.destroyed, true);
  assert.deepEqual(refused.writes.map(frame => frame.type), ['status']);
  assert.match(logs.at(-1), /请求帧超过/);
});

test('落后连接明确断开，重连按游标重放，背压期间的实时事件按序接续', async t => {
  const { connect, daemon, logs } = await daemonFixture(t, { maxPendingBytes: 220 });
  const good = connect(), slow = connect(64);
  slow.hold();
  for (let i = 1; i <= 4; i++) await daemon.notify('事件 ' + i);
  assert.equal(slow.socket.destroyed, true);
  assert.match(logs.at(-1), /待写超过.*请求重放/);
  assert.deepEqual(good.writes.slice(1).map(event => event.eventId), [1, 2, 3, 4]);

  const recovered = connect(64);
  recovered.hold();
  recovered.socket.push(encodeFrame({ type: 'replay', lastEventId: 0 }));
  await nextTurn();
  assert.equal(recovered.writes.length, 1);
  await daemon.notify('事件 5');
  recovered.unhold();
  await nextTurn();
  assert.deepEqual(recovered.writes.slice(1).map(event => event.eventId), [1, 2, 3, 4, 5]);
  assert.equal(recovered.socket.destroyed, false);
});

test('慢读时，已接纳的回执和单条都在限额内的补发帧全部写出', async () => {
  const wire = memorySocket(64);
  const logs = [];
  const connection = createEngineConnection(wire.socket, { maxRequestBytes: 220, maxPendingBytes: 220,
    onClose() {}, onFrame() {}, log: line => logs.push(line) });
  const frame = (type, bytes) => {
    const empty = { type, text: '' };
    const line = encodeFrame({ ...empty, text: 'x'.repeat(bytes - Buffer.byteLength(encodeFrame(empty))) });
    assert.equal(Buffer.byteLength(line), bytes);
    return line;
  };
  wire.hold();
  connection.replayFrom([frame('first', 80), frame('second', 130)].values());
  assert.equal(connection.writeResponse(frame('response', 120)), true);
  await nextTurn();
  assert.equal(wire.socket.writableLength, 80);
  assert.deepEqual(wire.writes, []);
  wire.unhold();
  await nextTurn();
  assert.deepEqual(wire.writes.map(item => item.type).sort(), ['first', 'response', 'second']);
  assert.equal(wire.socket.destroyed, false, logs.join('\n'));
  connection.disconnect();
});

test('低于高水位也跟踪待写，持续不读时提示重连补发', async () => {
  const wire = memorySocket(1024);
  const logs = [];
  const connection = createEngineConnection(wire.socket, { maxRequestBytes: 220, maxPendingBytes: 220,
    writeStallMs: 10, onClose() {}, onFrame() {}, log: line => logs.push(line) });
  wire.hold();
  const frames = [{ type: 'first' }, { type: 'second' }].map(encodeFrame);
  let released = false;
  function* replay() {
    try { yield* frames; }
    finally { released = true; }
  }
  connection.replayFrom(replay());
  assert.equal(wire.socket.writableLength, Buffer.byteLength(frames[0]));
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(wire.socket.destroyed, true);
  assert.equal(released, true);
  assert.match(logs.at(-1), /待写长时间未推进.*请求重放/);
});

test('实时帧待写时已请求的补发保留裁剪前的事件', async t => {
  const { connect, daemon, eventLogPath } = await daemonFixture(t);
  for (let id = 1; id <= 1000; id++) await daemon.notify(String(id));
  const wire = connect(64);
  assert.equal(wire.writes[0].eventReplayFrom, 1000);
  wire.hold();
  await daemon.notify('1001');
  const firstOnDisk = () => JSON.parse(fs.readFileSync(eventLogPath, 'utf8').split('\n', 1)[0]).eventId;
  assert.equal(firstOnDisk(), 2);
  wire.socket.push(encodeFrame({ type: 'replay', lastEventId: 1, throughEventId: 1000 }));
  await nextTurn();
  assert.ok(wire.socket.writableLength > 0);
  await daemon.notify('1002');
  await daemon.notify('1003');
  assert.equal(firstOnDisk(), 4);
  wire.unhold();
  await nextTurn();
  assert.deepEqual(wire.writes.find(frame => frame.type === 'replay_done')?.missing, []);
  assert.deepEqual(wire.writes.filter(frame => frame.type === 'notify').map(frame => frame.eventId),
    [1001, ...Array.from({ length: 999 }, (_, index) => index + 2), 1002, 1003]);
});

test('首帧尚未读取就断线时，已打开的事件账也会关闭', async t => {
  const { connect, daemon, eventLogPath } = await daemonFixture(t);
  await daemon.notify('账上事件');
  const wire = connect(64);
  wire.hold();
  await daemon.notify('待写实时事件');
  const open = fs.openSync;
  let replayFd;
  t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    const fd = open(file, flags, ...args);
    if (file === eventLogPath && flags === 'r') replayFd = fd;
    return fd;
  });
  wire.socket.push(encodeFrame({ type: 'replay', lastEventId: 0 }));
  await nextTurn();
  assert.ok(Number.isInteger(replayFd));
  assert.ok(fs.fstatSync(replayFd).size > 0);
  wire.socket.destroy();
  await nextTurn();
  assert.throws(() => fs.fstatSync(replayFd), { code: 'EBADF' });
});

for (const receiptFirst of [false, true]) {
  test(`${receiptFirst ? '回执' : '补发'}先占 socket，两条合规帧串行写全`, async t => {
    const wire = memorySocket(64);
    const logs = [];
    const connection = createEngineConnection(wire.socket, { maxRequestBytes: 220, maxPendingBytes: 220,
      onClose() {}, onFrame() {}, log: line => logs.push(line) });
    t.after(() => connection.disconnect());
    const replay = { type: 'event', text: '补'.repeat(34) };
    const receipt = { type: 'response', text: '回'.repeat(31) };
    const replayFrame = encodeFrame(replay), receiptFrame = encodeFrame(receipt);
    assert.ok(Buffer.byteLength(replayFrame) + Buffer.byteLength(receiptFrame) > 220);
    wire.hold();
    function* replayLines() { yield replayFrame; }
    const requestReplay = () => connection.replayFrom(replayLines());
    if (receiptFirst) {
      connection.writeResponse(receiptFrame);
      requestReplay();
    } else {
      requestReplay();
      assert.ok(connection.writeResponse(receiptFrame), logs.join('\n'));
    }
    assert.ok(wire.socket.writableLength > 0);
    assert.deepEqual(wire.writes, []);
    wire.unhold();
    await nextTurn();
    assert.deepEqual(wire.writes, receiptFirst ? [receipt, replay] : [replay, receipt]);
    assert.equal(wire.socket.destroyed, false, logs.join('\n'));
  });
}

test('持续完成分段写入的补发可以跨过停滞阈值', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const limit = 128;
  const writes = [];
  let write;
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, done) { write = { chunk, done, offset: 0 }; },
  });
  const logs = [];
  const connection = createEngineConnection(socket, { maxRequestBytes: limit, maxPendingBytes: limit,
    writeStallMs: 85, onClose() {}, onFrame() {}, log: line => logs.push(line) });
  t.after(() => connection.disconnect());
  const line = encodeFrame({ type: 'event', text: 'x'.repeat(83) });
  assert.ok(Buffer.byteLength(line) <= limit);
  function* replayLines() { yield line; }
  connection.replayFrom(replayLines());
  let elapsed = 0;
  while (write && !socket.destroyed) {
    const end = Math.min(write.offset + 10, write.chunk.length);
    writes.push(write.chunk.subarray(write.offset, end));
    write.offset = end;
    elapsed += 10;
    t.mock.timers.tick(10);
    if (end === write.chunk.length) {
      const { done } = write;
      write = null;
      done();
      await nextTurn();
    }
  }
  assert.ok(elapsed > 85);
  assert.equal(socket.destroyed, false, logs.join('\n'));
  assert.equal(Buffer.concat(writes).toString('utf8'), line);
});

test('旧桥接新引擎，中断补发以后旧格式仍能接上后续通知', async t => {
  const { daemon, connect } = await daemonFixture(t);
  await daemon.notify('一');
  await daemon.notify('二');
  await daemon.notify('三');
  const interrupted = connect(64);
  interrupted.hold();
  interrupted.socket.push(encodeFrame({ type: 'replay', lastEventId: 1 }));
  await nextTurn();
  await daemon.notify('四');
  assert.equal(interrupted.writes.length, 1);
  interrupted.socket.destroy();
  await nextTurn();
  const resumed = connect();
  resumed.socket.push(encodeFrame({ type: 'replay', lastEventId: 1 }));
  await nextTurn();
  assert.deepEqual(resumed.writes.slice(1).map(frame => [frame.type, frame.eventId]),
    [['notify', 2], ['notify', 3], ['notify', 4]]);
});

test('引擎实写失败形成缺号，新旧补发格式各走原连接', async t => {
  const { daemon, connect, eventLogPath } = await daemonFixture(t);
  await daemon.notify('合成一');
  await daemon.notify('合成二');
  const original = fs.openSync;
  let fail = true;
  t.mock.method(fs, 'openSync', (file, flag, ...rest) => {
    if (fail && file === eventLogPath && flag === 'a+') throw Object.assign(new Error('合成故障'), { code: 'ENOSPC' });
    return original(file, flag, ...rest);
  });
  await daemon.notify('合成三');
  fail = false;
  const current = connect(), legacy = connect();
  current.socket.push(encodeFrame({ type: 'replay', lastEventId: 1, throughEventId: 3 }));
  legacy.socket.push(encodeFrame({ type: 'replay', lastEventId: 1 }));
  await nextTurn();
  await daemon.notify('合成四');
  assert.deepEqual(current.writes.slice(1).map(frame => frame.eventId ?? frame), [2,
    { type: 'replay_done', from: 1, through: 3, missing: [[3, 3]] }, 4]);
  assert.deepEqual(legacy.writes.slice(1).map(frame => frame.eventId), [2, 4]);
});

test('超待写额度的最终回执保持原 JSONL，同号恢复可完整返回', async t => {
  const body = '合'.repeat(131) + '1234567';
  let asks = 0;
  const { connect } = await daemonFixture(t, { maxPendingBytes: 800 }, {
    async ask(_parts, _priority, onChunk) {
      asks++;
      onChunk({ kind: 'text', text: body });
      return body;
    },
  });
  const context = { source: 'terminal', trustZone: 'terminal' };
  const request = { requestId: 'long-ask', context };
  const first = connect();
  first.socket.push(encodeFrame({ ...request, type: 'request', source: 'terminal', stream: true,
    recoverable: true, payload: { text: '合成请求' } }));
  const expected = { type: 'response', requestId: request.requestId, ok: true,
    assistant: body, resultMeta: null, chunks: [{ kind: 'text', text: body }] };
  assert(Buffer.byteLength(encodeFrame(expected)) > 800);
  await nextTurn();
  const recovered = connect();
  recovered.socket.push(encodeFrame({ ...request, type: 'recover_ask' }));
  await nextTurn();
  assert.deepEqual(recovered.writes.find(frame => frame.type === 'response'), expected);
  assert.deepEqual(first.writes.find(frame => frame.type === 'response'), expected);
  assert.equal(recovered.socket.destroyed, false);
  assert.equal(asks, 1);
});

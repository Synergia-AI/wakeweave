// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
process.env.AGENT_PERSONA_PACK ??= 'example';
process.env.AGENT_DEPLOY_PROFILE ??= 'example';
require('../../../../apps/shared/install-agent-deploy-profile.js');
require('../../../../apps/shared/install-agent-persona-pack.js');
const { DurableInbox } = require('../../../../apps/bridge/bridge-inbox-composition.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTelegramPoller } = require('../../../../channels/telegram/transport/bridge-telegram-poller.cjs');

for (const restart of [false, true]) test(restart ? '旧标记重启沿用游标，不重复通知' : '首启积压和新私聊逐条先落账再推进游标', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-poll-contract-'));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  const previous = process.env.AGENT_DEPLOY_ROOT;
  process.env.AGENT_DEPLOY_ROOT = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENT_DEPLOY_ROOT;
    else process.env.AGENT_DEPLOY_ROOT = previous;
  });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ syncCommandMenu: !restart }));
  const marker = path.join(dir, '.drop-pending-done');
  const offset = path.join(dir, 'offset');
  const events = [], seen = [], timers = [], menus = new Map();
  const filePath = path.join(dir, 'telegram-live.jsonl');
  const inbox = new DurableInbox({ filePath, log() {} });
  const receive = inbox.receive.bind(inbox);
  inbox.receive = update => {
    const accepted = receive(update);
    events.push(['receive', update.update_id]);
    return accepted;
  };
  if (restart) fs.writeFileSync(marker, 'done');
  const readiness = [];
  const delays = [];
  const startup = [];
  t.mock.method(console, 'log', value => {
    if (String(value).includes('桥已启动') || String(value).includes('已开始收信')) startup.push([seen.length, value]);
    if (String(value).startsWith('[telegram-intake]')) delays.push(value);
  });
  const date = Math.floor(Date.now() / 1000) - 1;
  const message = update_id => ({ update_id, message: { from: { id: 1 }, chat: { type: 'private', id:1 }, text:'fixture', message_id:update_id, date } });
  let draining = false;
  async function tg(method, args) {
    if (method === 'getMe') return { ok:true, result: { id:9, username:'fixture_bot' } };
    if (method === 'setMyCommands') { menus.set(args.scope.type,args.commands); return { ok:true, result:true }; }
    if (method === 'getMyCommands') return { ok:true, result:menus.get(args.scope.type) || [] };
    assert.equal(method,'getUpdates'); seen.push([args.timeout,args.offset]);
    if (seen.length === 1) return { result:[message(40)] };
    if (seen.length === 2) return { result:[] };
    if (seen.length === 3) return { result:[message(42)] };
    draining = true; return { result:[] };
  }
  const noop = () => {};
  const poll = createTelegramPoller({
    host: { acquireSingleInstanceLock:noop, capLogFile:noop, maintenanceTimer:(_fn,ms)=>{timers.push(ms);return {unref(){}};},
      isDraining:()=>draining, sleep:async()=>assert.fail('unexpected poll retry') },
    position: { initialOffset:restart ? 40 : 0, onReceiving:value=>readiness.push(value), OFFSET_FILE:offset, DROP_MARKER:marker,
      writeState:(file,n)=>{fs.writeFileSync(file,String(n));events.push([path.basename(file),n]);},
      appendSpool:x=>events.push(['bootstrap',x.droppedCount]), publishIdentity:(id,user)=>events.push(['bot',id,user]) },
    telegram: { tg, sendMessage:async(chat,text)=>{events.push(['notice',chat]);},
      config:{heartbeatEnabled:false}, WORKDIR:dir, PRIVATE_USERS:new Set(['1']), ALLOWED_GROUPS:new Map() },
    intake: { inbox,
      ownerEditIntake:{resume:noop}, replayPendingUpdates:async()=>{}, durableDispatcher:{start:noop}, isGroupChatUpdate:()=>false,
      applyInflightBackpressure:noop, isDeliveryRecoveryUpdate:()=>false, processDurableUpdate: u => {
        events.push(['handle', u.update_id]);
        inbox.markDone(u.update_id);
      } },
    callbacks:{}, room: {coordWiring:{client:{health:async()=>({})}},groupFlow:{refresh:noop,start:noop},
      observeGroupMigration:async()=>null,retryMigrationNotifications:noop,retryFlowAcknowledgements:noop},
    heartbeat:{ startHeartbeatOutboxPeek:()=>assert.fail('disabled heartbeat must not attach a timer') }
  });
  await poll();
  assert.equal(menus.size, restart ? 0 : 3);
  const reopened = new DurableInbox({ filePath, log() {} });
  for (const id of [40, 42]) assert.deepEqual(reopened.inspect(id).update, message(id));
  assert.equal(delays.length, 2);
  const parts = /^\[telegram-intake\] atMs=(\d+) delayMs=(\d+)$/.exec(delays[0]);
  assert.ok(parts);
  assert.equal(Number(parts[2]), Number(parts[1]) - date * 1000);
  assert.deepEqual(seen, [[30, restart ? 40 : 0], [30, 41], [30, 41], [30, 43]]);
  assert.deepEqual(events, [['bot','9','fixture_bot'], ['receive',40], ['offset',41], ['handle',40],
    ['receive',42], ['offset',43], ['handle',42]]);
  assert.deepEqual(readiness, [true]);
  assert.deepEqual(startup.map(item => item[0]), [0, 1]);
  assert.match(startup[0][1], /等待轮询确认/);
  assert.match(startup[1][1], /已开始收信/);
  assert.equal(fs.existsSync(marker), restart);
  if (restart) assert.equal(fs.readFileSync(marker, 'utf8'), 'done');
  assert.equal(fs.readFileSync(offset, 'utf8'), '43');
  assert(!timers.includes(3000));
});

test('状态命令区分引擎模式和收信进度', async () => {
  const { agentCommand } = require('../../../../core/contracts/runtime-identity.cjs');
  const { createBridgeAdminCommands } = require('../../../../channels/telegram/commands/bridge-admin-commands.cjs');
  let receiving = false;
  const replies = [];
  const { handleAdminCommand } = createBridgeAdminCommands({
    PRIVATE_USERS: new Set(['1']), env: {}, config: {}, getEngine: () => ({}),
    getEngineMode: () => 'daemon', getBackendMode: () => 'openrouter', isReceiving: () => receiving,
    sendMessage: async (_, text) => replies.push(text),
  });
  const ask = () => handleAdminCommand('/' + agentCommand('status'), '1', '1', true);
  await ask();
  receiving = true;
  await ask();
  assert.match(replies[0], /尚未确认收信/);
  assert.match(replies[1], /已开始收信/);
  assert.match(replies[1], /daemon/);
});

test('关闭心跳后重开收件账，按人类只读列出未确认的私聊分片', async t => {
  const { agentCommand } = require('../../../../core/contracts/runtime-identity.cjs');
  const { freezeDurableChunks } = require('../../../../core/durable/durable-outbound.js');
  const { createBridgeDeliveryReview } = require('../../../../apps/bridge/bridge-delivery-review.cjs');
  const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'review-'));
  t.after(() => temp.remove());
  const directory = temp.path;
  const filePath = path.join(directory, 'telegram-live.jsonl');
  const original = new DurableInbox({ filePath });
  const msg = id => ({ message_id: 1, chat: { type: 'private', id }, from: { id }, text: '合成输入' });
  for (const id of [7, 8]) {
    original.receive({ update_id: id, message: msg(id) });
    original.markProcessing(id);
    freezeDurableChunks(original, id, '合成回复' + id, [{ kind: 'content', text: '合成回复' + id }]);
    const deliveryKey = 'update-' + id + ':chunk-0:part-0';
    original.markOutboundAttempt([id], deliveryKey, { chatId: String(id), method: 'sendMessage' });
    original.markOperatorPaused(id, Object.assign(Error('模拟超时'), { manualRetryOnly: true,
      deliveryOutcome: 'unknown', deliveryKey, deliveryAttemptNumber: 1, telegramMethod: 'sendMessage' }));
  }
  const inbox = new DurableInbox({ filePath });
  const before = fs.readFileSync(filePath);
  const replies = [];
  const review = createBridgeDeliveryReview({ directory, inbox, config: { heartbeatEnabled: false },
    PRIVATE_USERS: new Set(['7', '8']), maintenanceTimer: () => ({}), scheduleSnapshot() {},
    sendMessage: async (_, text) => replies.push(text) });
  const command = '/' + agentCommand('delivery');
  const run = args => review.handleDeliveryReviewCommand(command + args, '7', '7', true, msg(7), 9);
  await run('');
  assert.match(replies[0], /收件账.*1.*inbox 7/);
  assert.doesNotMatch(replies[0], /不可读|inbox 8/);
  await run(' inbox 7');
  assert.match(replies.at(-1), /只读.*7[\s\S]*合成回复7/);
  await run(' inbox 8');
  await run(' resend 7');
  assert.doesNotMatch(replies.join(''), /合成回复8/);
  await review.writeDeliveryReviewSnapshot();
  const snapshot = JSON.parse(fs.readFileSync(path.join(directory, '.delivery-review-snapshot.json')));
  assert.equal(snapshot.unavailable, undefined);
  assert.equal(snapshot.count, 2);
  assert.equal(snapshot.inboxCount, 2);
  assert.doesNotMatch(JSON.stringify(snapshot), /合成输入|合成回复/);
  Object.defineProperty(inbox, 'heartbeatPublicationUnavailable', { value: true });
  await run('');
  assert.match(replies.at(-1), /发布账本目前不可读.*[\s\S]*inbox 7/);
  await review.writeDeliveryReviewSnapshot();
  const impaired = JSON.parse(fs.readFileSync(path.join(directory, '.delivery-review-snapshot.json')));
  assert.equal(impaired.unavailable, 'ledger_unavailable');
  assert.equal(impaired.count, 2);
  assert.deepEqual(snapshot.items.map(row => row.updateId), [7, 8]);
  assert.equal(inbox.getStateHeader(7).state, 'operator-paused');
  assert.deepEqual(fs.readFileSync(filePath), before);
});

test('首启慢盘连续收件时，页内可处理握手，排空后不越过下一条', async t => {
  const dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'poll-slow-'));
  t.after(() => dir.remove());
  const before = process.env.AGENT_DEPLOY_ROOT;
  process.env.AGENT_DEPLOY_ROOT = dir.path;
  t.after(() => {
    if (before === undefined) delete process.env.AGENT_DEPLOY_ROOT;
    else process.env.AGENT_DEPLOY_ROOT = before;
  });
  fs.writeFileSync(path.join(dir.path, 'config.json'), '{"syncCommandMenu":false}');
  const inbox = new DurableInbox({ filePath: path.join(dir.path, 'telegram-live.jsonl') });
  const idle = () => {};
  const offsets = [];
  const handled = [];
  let draining = false;
  const engine = Promise.withResolvers();
  let receivedBeforeReady;
  let handshake;
  const updates = [1, 2, 3].map(id => ({ update_id: id, message: {
    from: { id: 7 }, chat: { type: 'private', id: 7 }, message_id: id, text: '积压' + id,
  } }));
  const poll = createTelegramPoller({
    host: { firstEngineReady: engine.promise, acquireSingleInstanceLock: idle, capLogFile: idle, maintenanceTimer: () => ({ unref: idle }),
      isDraining: () => draining, sleep: () => assert.fail('轮询异常') },
    position: { initialOffset: 0, publishIdentity: idle, writeState(_, next) {
      assert.equal(inbox.getStateHeader(next - 1).state, 'received');
      offsets.push(next);
      if (next === 2) {
        handshake = setImmediate(() => { draining = true; });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
      }
    } },
    telegram: { tg: async method => {
      if (method === 'getMe') return { ok: true, result: { id: 9 } };
      assert.equal(method, 'getUpdates');
      if (offsets.length) draining = true;
      else setImmediate(() => {
        receivedBeforeReady = inbox.pendingCount();
        engine.resolve();
      });
      return { result: updates };
    }, config: {}, WORKDIR: dir.path, PRIVATE_USERS: new Set(['7']), ALLOWED_GROUPS: new Map() },
    intake: { inbox, ownerEditIntake: { resume: idle }, replayPendingUpdates: async () => {},
      durableDispatcher: { start: idle }, isGroupChatUpdate: () => false, applyInflightBackpressure: idle,
      isDeliveryRecoveryUpdate: () => false, processDurableUpdate: u => handled.push(u.update_id) },
    callbacks: {}, heartbeat: {}, room: { coordWiring: { client: { health: async () => ({}) } },
      groupFlow: { refresh: idle, start: idle }, observeGroupMigration: idle,
      retryMigrationNotifications: idle, retryFlowAcknowledgements: idle },
  });
  await poll();
  clearImmediate(handshake);
  await engine.promise;
  assert.equal(receivedBeforeReady, 0);
  assert.deepEqual(offsets, [2]);
  assert.deepEqual(handled, [1]);
  assert.equal(inbox.pendingCount(), 1);
});

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { AsyncLocalStorage } = require('node:async_hooks');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { duplexPair } = require('node:stream');
const { test } = require('node:test');

process.env.AGENT_DEPLOY_PROFILE ??= 'example';
process.env.AGENT_PERSONA_PACK ??= 'example';
require('../../../../apps/shared/install-agent-deploy-profile.js');
require('../../../../apps/shared/install-agent-persona-pack.js');

const { createBridgeConversation } = require('../../../../apps/bridge/bridge-conversation.cjs');
const { DurableInbox } = require('../../../../apps/bridge/bridge-inbox-composition.cjs');
const { createInboxRuntime } = require('../../../../apps/bridge/bridge-inbox-runtime.cjs');
const { createGroupReplyGenerator } = require('../../../../channels/telegram/group/bridge-group-generation.cjs');
const { createGroupQueue } = require('../../../../channels/telegram/group/bridge-group-queue.cjs');
const { createGroupIngress } = require('../../../../channels/telegram/group/bridge-group-ingress.cjs');
const { createFrozenGroupReplay } = require('../../../../channels/telegram/group/bridge-frozen-group-replay.cjs');
const { createPrivateMessageHandler } = require('../../../../channels/telegram/transport/bridge-private-message.cjs');
const { createTelegramContext } = require('../../../../channels/telegram/transport/bridge-telegram-context.cjs');
const { createAgentEngineClient } = require('../../../../core/session/agent-engine-client.js');
const { MAX_ENGINE_REQUEST_BYTES } = require('../../../../core/contracts/engine-jsonl.cjs');
const { runtimeName } = require('../../../../core/contracts/runtime-identity.cjs');

const frameBytes = 48 * 1024 ** 2;
const capacityMessage = `引擎请求超过 ${frameBytes} 字节`;
const noop = () => {};
const tg = async () => {};
const fail = () => assert.fail('本用例不允许模型分派或额外投递');

function connectEngine(t, source = 'telegram', assistant = '合成回复') {
  const [client, peer] = duplexPair();
  const wire = [];
  const sendFrame = frame => peer.write(JSON.stringify(frame) + '\n');
  peer.on('data', bytes => {
    const frame = JSON.parse(bytes);
    wire.push(frame);
    if (frame.type === 'request') {
      sendFrame({ type: 'response', requestId: frame.requestId, ok: true, assistant });
    }
  });
  t.mock.method(net, 'createConnection', () => {
    queueMicrotask(() => {
      client.emit('connect');
      sendFrame({ type: 'status', recoverAskVersion: 1 });
    });
    return client;
  });
  const engine = createAgentEngineClient({ source, socketPath: 'fixture' });
  t.after(() => { engine.close(); peer.destroy(); });
  return { engine, wire };
}

function fixture(t, assistant) {
  const scratch = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'request-capacity-'));
  t.after(() => scratch.remove());
  const reopen = () => new DurableInbox({ filePath: path.join(scratch.path, 'inbox.jsonl'), log: noop });
  const { engine, wire } = connectEngine(t, 'telegram', assistant);
  const updateStorage = new AsyncLocalStorage();
  const sends = [], logs = [];
  t.mock.method(console, 'log', line => logs.push(line));
  t.mock.method(console, 'error', line => logs.push(line));
  const oversizedText = '界'.repeat(frameBytes / 3);
  let oversizedCalls = 0;
  const { buildEngineRequestContext: buildContext } = createTelegramContext({
    FAMILY_GROUPS: new Set(), PRIVATE_USERS: new Set(['10']), getBotId: () => '99',
  });
  const buildEngineRequestContext = context => {
    const oversized = context.updateId === 1 || context.causalIds?.includes(1);
    if (oversized) oversizedCalls += 1;
    return buildContext({
      ...context,
      // 保持正文 part 在其独立上限内，用请求上下文跨过同一个 48 MiB 序列化边界。
      ...(oversized ? { historyUserText: oversizedText } : {}),
    });
  };
  const sendMessage = async (...args) => sends.push(args);
  const conversationFor = inbox => createBridgeConversation({
    engine, inbox, updateStorage, buildEngineRequestContext, BACKEND_MODE: 'agy', IMAGE_CACHE_DIR: scratch.path,
  });
  const runtimeFor = (inbox, handlers) => createInboxRuntime({
    config: { albumWindowMs: 0, privateFollowUpMerge: false },
    inbox, updateStorage, PRIVATE_USERS: new Set(['10']), failedGroupChats: new Map(),
    isDeliveryRecoveryUpdate: () => false, acknowledgeSettledEngineResult: noop,
    sendMessage, tg, ...handlers,
  });
  return { reopen, runtimeFor, conversationFor, updateStorage, sends, logs, wire, sendMessage,
    buildEngineRequestContext, imageDir: scratch.path, oversizedCalls: () => oversizedCalls };
}

function incoming(id, group = false) {
  return { update_id: id, message: {
    message_id: id, chat: { id: group ? -40 : 10, type: group ? 'group' : 'private' },
    from: { id: 10 }, text: '合成原文 ' + id,
  } };
}

function assertPaused(inbox, original) {
  const state = inbox.inspect(original.update_id);
  assert.equal(state.state, 'operator-paused');
  assert.equal(state.failureMetadata.category, 'manual_retry_only');
  assert.equal(state.nextRetryAt, null);
  assert.equal(state.attempts, 0);
  assert.equal(state.error, capacityMessage);
  assert.equal(state.engineRecovery, undefined);
  assert.deepEqual(state.update, original);
}

test('私聊超限有容量提示及收件失败日志，重开不重试，同一私聊随后仍能回复', async t => {
  assert.equal(MAX_ENGINE_REQUEST_BYTES, frameBytes);
  const f = fixture(t);
  const runtime = inbox => {
    const processPrivate = createPrivateMessageHandler({
      tg, askAgent: f.conversationFor(inbox).askAgent, currentUpdateId: () => f.updateStorage.getStore()?.updateId,
      inbox, sendMessage: f.sendMessage, notifyHeartbeatExperience: noop,
    });
    return f.runtimeFor(inbox, {
      handle: (msg, { updateId }) => processPrivate(msg, { updateId, senderName: '合成测试' }, msg.text),
      dispatchExactGroupBatch: fail,
    });
  };
  const original = incoming(1);
  const inbox = f.reopen();
  inbox.receive(original);
  await runtime(inbox).processDurableUpdate(original);
  assertPaused(inbox, original);
  assert.deepEqual(f.wire, []);
  assert.equal(f.sends.length, 1);
  assert.match(f.sends[0][1], /原始消息已保留/);
  assert.equal(f.sends[0][3].deliveryKey, 'update-1:capacity');
  assert.ok(f.logs.includes(`分派 update 1 失败，已进入 operator-paused：${capacityMessage}`));

  const reopened = f.reopen();
  const afterRestart = runtime(reopened);
  const later = incoming(2);
  reopened.receive(later);
  await afterRestart.replayPendingUpdates();
  await afterRestart.durableDispatcher.retryDue();
  assertPaused(reopened, original);
  assert.equal(reopened.inspect(2).state, 'done');
  assert.equal(f.oversizedCalls(), 1);
  assert.deepEqual(f.wire.map(frame => frame.op), ['ask']);
  assert.equal(f.sends.at(-1)[1], '合成回复');
});

test('冻结群批启动重放超限时每个成员都保留，记录批次号和容量原因', async t => {
  const f = fixture(t);
  const inbox = f.reopen();
  const originals = [incoming(1, true), incoming(2, true)];
  for (const original of originals) inbox.receive(original);
  const batch = inbox.markGroupBatch(originals.map(original => ({
    updateId: original.update_id, messageId: original.message.message_id, chatId: '-40',
    senderId: '10', senderName: '合成测试', text: original.message.text, receivedAt: 1,
  })));
  const failedGroupChats = new Map();
  const { generateGroupReplies } = createGroupReplyGenerator({
    inbox, groupWake: { enabled: () => false }, tg, failedGroupChats, sendMessage: fail,
    askEngineOrRecover: f.conversationFor(inbox).askEngineOrRecover,
    groupCarry: { recentLooks: () => [], openerNote: () => null },
    buildEngineRequestContext: f.buildEngineRequestContext, groupPresenceFor: () => '',
    IMAGE_CACHE_DIR: f.imageDir, BACKEND_MODE: 'agy', ALLOWED_GROUPS: new Map(),
    PRIVATE_USERS: new Set(['10']), OWNER_WORK_EXCLUDED_GROUPS: new Set(),
  });
  const dispatchExactGroupBatch = createFrozenGroupReplay({
    generateGroupReplies, sendGroupReaction: fail, sendGroupReply: fail, failedGroupChats,
  });
  const runtime = f.runtimeFor(inbox, { handle: fail, dispatchExactGroupBatch });
  await runtime.replayPendingUpdates();
  await runtime.durableDispatcher.retryDue();
  const reopened = f.reopen();
  for (const original of originals) assertPaused(reopened, original);
  assert.deepEqual(reopened.groupBatchForUpdate(1).updateIds, [1, 2]);
  assert.equal(reopened.hasEarlierBlockedEntry(incoming(3, true)), false);
  assert.ok(f.logs.includes(`[spool] 启动重放失败 batch=${batch.batchId}: ${capacityMessage}`));
  assert.equal(f.oversizedCalls(), 1);
  assert.deepEqual(f.wire, []);
});

test('独立补录调用收到明确的超限错误，未写请求帧', async t => {
  const { engine, wire } = connectEngine(t, 'terminal');
  const text = '界'.repeat(190_000);
  const turns = Array.from({ length: 45 }, (_, i) => ({
    importId: `agy-20000101T0000${String(i).padStart(2, '0')}000Z`,
    user: '〔补录·合成〕\n' + text, assistant: text,
  }));
  await assert.rejects(engine.importTurns(turns, { dryRun: false }, { source: 'terminal', trustZone: 'terminal' }), {
    code: runtimeName('inputCapacityError'), message: capacityMessage, manualRetryOnly: true,
  });
  assert.deepEqual(wire, []);
});

test('实时群批超限先落人工暂停，下一批在私聊提示完成前照常分派', async t => {
  const f = fixture(t, '{"replies":[]}');
  const inbox = f.reopen();
  const first = incoming(1, true), next = incoming(2, true);
  const chatId = '-40';
  const config = {};
  const PRIVATE_USERS = new Set(['10']);
  const failedGroupChats = new Map();
  const groupWake = { enabled: () => false, timingFor: () => null };
  const { generateGroupReplies } = createGroupReplyGenerator({
    inbox, groupWake, tg, failedGroupChats, sendMessage: fail,
    askEngineOrRecover: f.conversationFor(inbox).askEngineOrRecover,
    groupCarry: { recentLooks: () => [], openerNote: () => null, rememberImages: noop },
    groupIngressHint: { finish: noop },
    buildEngineRequestContext: f.buildEngineRequestContext, groupPresenceFor: () => '',
    IMAGE_CACHE_DIR: f.imageDir, BACKEND_MODE: 'agy', ALLOWED_GROUPS: new Map(),
    PRIVATE_USERS, OWNER_WORK_EXCLUDED_GROUPS: new Set(),
  });
  const generation = Promise.withResolvers(), rejectFirst = Promise.withResolvers();
  const noticeStarted = Promise.withResolvers(), noticeFinished = Promise.withResolvers();
  let previousStateAtNextBatch;
  let rolledBackBeforeNextBatch = false;
  const batcher = createGroupQueue({
    config, inbox, groupWake, failedGroupChats, batchReplyIndexes: new WeakMap(),
    delivery: { completeGroupBatch: noop, sendGroupReply: fail },
    generateGroupReplies: async (batch, options) => {
      if (batch[0].updateId === 1) {
        generation.resolve();
        await rejectFirst.promise;
      } else {
        previousStateAtNextBatch = f.reopen().inspect(1).state;
        assert.ok(rolledBackBeforeNextBatch, '前批收件与游标收尾必须先完成');
      }
      return generateGroupReplies(batch, options);
    },
    notifyGroupFailure: async () => {
      noticeStarted.resolve(f.reopen().inspect(1).state);
      await noticeFinished.promise;
    },
    waitForBatchSettlement: batch => runtime.waitForGroupBatchSettlement(batch),
  });
  const { enqueueGroupMessage } = createGroupIngress({
    config, inbox, PRIVATE_USERS, groupBatcher: batcher, IMAGE_CACHE_DIR: f.imageDir,
    rollbackGroupContextCursor: () => { rolledBackBeforeNextBatch = true; },
  });
  const queued = [Promise.withResolvers(), Promise.withResolvers()];
  const runtime = f.runtimeFor(inbox, {
    dispatchExactGroupBatch: fail,
    handle: async (msg, { updateId }) => {
      const result = await enqueueGroupMessage({
        updateId, messageId: msg.message_id, chatId, senderId: '10', senderName: '合成测试', text: msg.text,
      }, { deferCompletion: true });
      queued[updateId - 1].resolve();
      return { groupCompletion: result.completion };
    },
  });
  inbox.receive(first);
  const a = runtime.ingestGroupUpdate(first);
  await queued[0].promise;
  const flush = batcher.flush(chatId);
  await generation.promise;
  inbox.receive(next);
  const b = runtime.ingestGroupUpdate(next);
  await queued[1].promise;
  assert.equal(inbox.hasEarlierBlockedEntry(next), true, '仍在处理的前批继续占住顺序');
  rejectFirst.resolve();
  try {
    const pausedAtNotice = await noticeStarted.promise;
    assert.equal(pausedAtNotice, 'operator-paused');
    await flush;
    await Promise.all([a, b]);
    assert.equal(previousStateAtNextBatch, 'operator-paused');
    assertPaused(f.reopen(), first);
    assert.equal(f.reopen().inspect(2).state, 'done');
    assert.deepEqual(f.wire.map(frame => frame.op), ['ask']);
  } finally {
    noticeFinished.resolve();
    await Promise.allSettled([flush, a, b]);
  }
});

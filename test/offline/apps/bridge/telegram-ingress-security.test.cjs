// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

process.env.AGENT_PERSONA_PACK ??= 'example';
process.env.AGENT_DEPLOY_PROFILE ??= 'example';
require('../../../../apps/shared/install-agent-deploy-profile.js');
require('../../../../apps/shared/install-agent-persona-pack.js');

const { DurableInbox } = require('../../../../apps/bridge/bridge-inbox-composition.cjs');
const { createBridgeMediaCache } = require('../../../../apps/bridge/bridge-media-cache.cjs');
const { createTelegramPoller } = require('../../../../channels/telegram/transport/bridge-telegram-poller.cjs');
const { createTelegramRouter } = require('../../../../channels/telegram/transport/bridge-message-router.cjs');
const { createOwnerEditIntake } = require('../../../../channels/telegram/transport/owner-edit-intake.js');
const { createDurableDispatcher } = require('../../../../core/durable/durable-dispatcher.js');
const media = require('../../../../channels/telegram/media/image-utils.cjs');

const noop = () => {};
const group = { id: -40, type: 'group' };
const dm = { id: 10, type: 'private' };
const notice = '附件缓存预算不足';
const makeMessage = (id, chat, from = 10, extra = {}) =>
  ({ message_id: id, chat, from: { id: from }, text: '测试 ' + id, ...extra });
const update = (id, chat, from, extra) =>
  ({ update_id: id, message: makeMessage(id, chat, from, extra) });

function fixtureInbox(t) {
  const scratch = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'ingress-contract-'));
  t.after(() => scratch.remove());
  const filePath = path.join(scratch.path, 'inbox.jsonl');
  const inbox = new DurableInbox({ filePath, log: noop });
  return { root: scratch.path, inbox, filePath };
}

function makeRouter(privateUsers, delivered, downloadFiles = async () => ({ files: [], notes: [] })) {
  const commands = new Proxy({
    handleGateCommand: (msg, text) => {
      if (text !== '/gate') return false;
      delivered.push(['gate', msg.message_id]);
      return true;
    },
  }, { get: (obj, key) => obj[key] || noop });
  return createTelegramRouter({
    commands,
    groups: {
      readDynamicGroups: () => ({}), allowGroupIngress: () => true, rememberGroupPassive: noop,
      groupWake: { enabled: () => false }, isHeartbeatOpening: () => false,
      groupBotRuns: new Map(), currentBotLimit: () => ({ limit: 5 }), deltaGroupContext: () => '',
      groupIngressHint: { start: noop, finish: noop }, advanceGroupContextCursor: noop,
      enqueueGroupMessage: msg => { delivered.push(['group', msg.updateId, msg.text]); return {}; },
    },
    media: { ...media, downloadTelegramImages: async msg => ({
      images: msg.photo ? [{ mimeType: 'image/jpeg' }] : [], notes: [],
    }), downloadTelegramFiles: downloadFiles },
    conversation: {
      processPrivateMessage: (msg, context, text) => delivered.push(['dm', context.updateId, text]),
      telegramSemanticMessages: () => [],
    },
    policy: {
      care: { isOwner: id => privateUsers.has(id), noteOwnerMessage: noop },
      PRIVATE_USERS: privateUsers, ALLOWED_GROUPS: new Map([['-40', {}]]), config: {},
      OWNER_WORK_EXCLUDED_GROUPS: new Set(), isNonConversationalBotMessage: () => false,
    },
    telegram: { getIdentity: () => ({ botId: '99', botUsername: 'fixture_bot' }) },
  });
}

async function checkIngressMatrix(t, malformed = []) {
  const { root, inbox, filePath } = fixtureInbox(t);
  const marker = path.join(root, 'bootstrapped');
  fs.writeFileSync(marker, '');
  const delivered = [], traces = [], tasks = [];
  const privateUsers = new Set(['10']);
  const handle = makeRouter(privateUsers, delivered);
  const durable = createDurableDispatcher({ inbox, log: noop, dispatchGroupBatch: noop,
    dispatchUpdate: u => handle(u.message, { updateId: u.update_id }) });
  const edits = createOwnerEditIntake({ inbox, track: task => tasks.push(task),
    run: async (u, beforeEffect) => {
      assert.ok(inbox.getOperationResult('owner-edit:7:intent'));
      beforeEffect();
      delivered.push(['edit', u.update_id]);
    },
  });
  const logs = [];
  t.mock.method(console, 'log', line => logs.push(String(line)));
  const updates = [
    update(1, dm, 20, { text: '不可落盘的测试正文' }),
    update(2, dm),
    update(3, group, 20),
    update(4, { id: -50, type: 'supergroup' }, 10, { text: '/gate' }),
    update(5, group, 10, { text: '', migrate_to_chat_id: -60 }),
    { update_id: 6, channel_post: makeMessage(6, { id: -80, type: 'channel' }, 20) },
    { update_id: 7, edited_message: makeMessage(7, dm) },
    { update_id: 8, callback_query: { id: 'callback', data: 'panel' } },
    { update_id: 9, message_reaction: { chat: group, message_id: 3 } },
    update(10, dm, 20),
    update(11, dm, 10),
    { update_id: 12, message: { ...makeMessage(12, dm), from: undefined } },
    { ...update(13, dm, 10), future_telegram_field: {} },
    update(14, dm, 20, { text: '', photo: [{ file_id: 'synthetic' }] }),
    { update_id: 15, callback_query: { id: 'drawing', data: 'pic:outline' } },
    ...malformed,
  ];
  let draining = false, requested = false;
  const menus = new Map();
  const dispatch = u => {
    assert.deepEqual(inbox.inspect(u.update_id).update, u);
    traces.push(['dispatch', u.update_id]);
    if (malformed.includes(u)) {
      tasks.push(assert.rejects(durable.processUpdate(u), TypeError));
      return;
    }
    tasks.push(handle(u.message, { updateId: u.update_id }));
    inbox.markDone(u.update_id);
  };
  const poll = createTelegramPoller({
    host: { acquireSingleInstanceLock: noop, capLogFile: noop, maintenanceTimer: () => ({ unref: noop }),
      isDraining: () => draining, sleep: async () => assert.fail('不应进入轮询重试') },
    position: { initialOffset: 1, OFFSET_FILE: path.join(root, 'offset'), DROP_MARKER: marker,
      writeState: (_file, offset) => {
        const u = updates.find(item => item.update_id === offset - 1);
        traces.push(['offset', offset, !!inbox.inspect(offset - 1)]);
        if (u.update_id === 7) assert.ok(inbox.getOperationResult('owner-edit:7:intent'));
        if (u.update_id === 15) assert.ok(inbox.getOperationResult('drawing:15'));
      },
      publishIdentity: noop },
    telegram: { PRIVATE_USERS: privateUsers, ALLOWED_GROUPS: new Map(), WORKDIR: root,
      config: { heartbeatEnabled: false }, tg: async (method, args) => {
        if (method === 'getMe') return { ok: true, result: { id: 99, username: 'fixture_bot' } };
        if (method === 'setMyCommands') { menus.set(args.scope.type, args.commands); return { ok: true }; }
        if (method === 'getMyCommands') return { ok: true, result: menus.get(args.scope.type) || [] };
        assert.equal(method, 'getUpdates');
        if (!requested) { requested = true; return { result: updates }; }
        assert.equal(args.offset, 16 + malformed.length);
        draining = true;
        return { result: [] };
      } },
    intake: { inbox, ownerEditIntake: edits, updateStorage: { run: (_store, fn) => fn() },
      replayPendingUpdates: async () => {}, durableDispatcher: { start: noop },
      isGroupChatUpdate: u => ['group', 'supergroup'].includes(u.message?.chat.type),
      applyInflightBackpressure: noop, isDeliveryRecoveryUpdate: () => false,
      ingestGroupUpdate: dispatch, processDurableUpdate: dispatch },
    callbacks: { handleDeliveryReviewCallback: async (_query, id) => { delivered.push(['callback', id]); return true; },
      drawingPort: {}, answerDrawingCallback: async (_query, id) => {
        inbox.markOperationResult('drawing:15', id, {});
        delivered.push(['drawing', id]);
      },
      handleReaction: u => delivered.push(['reaction', u.update_id]) },
    room: { coordWiring: { client: { health: async () => ({}) } }, groupFlow: { refresh: noop, start: noop },
      observeGroupMigration: async u => {
        if (u.message?.migrate_to_chat_id) delivered.push(['migration', u.update_id]);
        if (u.update_id === 10) { privateUsers.add('20'); privateUsers.delete('10'); }
      }, retryMigrationNotifications: noop, retryFlowAcknowledgements: noop },
    heartbeat: {},
  });
  await poll();
  await Promise.all(tasks);
  const storedBeforeOffset = traces.filter(row => row[0] === 'offset' && row[2]).map(row => row[1] - 1);
  assert.deepEqual(storedBeforeOffset, [2, 3, 4, 5, 6, 10, 12, 13, 14, ...malformed.map(u => u.update_id)]);
  assert.deepEqual(traces.filter(row => row[0] === 'dispatch').map(row => row[1]), storedBeforeOffset);
  assert.deepEqual(delivered.map(row => row.slice(0, 2)).sort(), [
    ['callback', 8], ['dm', 10], ['dm', 14], ['dm', 2], ['drawing', 15], ['edit', 7],
    ['gate', 4], ['group', 3], ['migration', 5], ['reaction', 9],
  ]);
  const reopened = new DurableInbox({ filePath, log: noop });
  assert.equal(reopened.inspect(1), null);
  assert.equal(reopened.inspect(11), null);
  assert.ok(reopened.getOperationResult('owner-edit:7:done'));
  for (const u of malformed) {
    assert.equal(reopened.inspect(u.update_id).state, 'failed');
    assert.deepEqual(reopened.inspect(u.update_id).update, u);
  }
  assert.equal(logs.filter(s => s === '挡掉非授权私聊 from=20').length, 1);
  assert.equal(logs.filter(s => s === '挡掉非授权私聊 from=10').length, 2);
}

test('收件矩阵沿用各入口，名单变更在同一批生效，未授权原文不进收件账', t => checkIngressMatrix(t));

test('未知引用与发送者形状先留原更新，再经路由记为失败', t => checkIngressMatrix(t, [
  update(16, { id: 40, type: 'private' }, 30, { reply_to_message: { text: 9 } }),
  update(17, { id: 41, type: 'private' }, 30, { reply_to_message: { caption: 4 } }),
  update(18, { id: 42, type: 'private' }, 30, { from: { id: 30, username: { toString: '合成' } } }),
]));

test('附件拒收发生在传输前，收件账和路由仍交付原文字及说明', async t => {
  const { root, inbox } = fixtureInbox(t);
  const incoming = update(14, group, 10, {
    document: { file_id: 'fixture', file_size: 4, file_name: 'fixture.txt', mime_type: 'text/plain' },
  });
  assert.ok(inbox.receive(incoming));
  const calls = [], logs = [], delivered = [];
  const fetchImpl = async url => {
    calls.push(url.endsWith('/getFile') ? 'metadata' : 'body');
    return calls.at(-1) === 'metadata'
      ? Response.json({ ok: true, result: { file_size: 4, file_path: 'fixture' } })
      : new Response('abcd');
  };
  const attachmentBudget = { reserve: (_message, _dir, bytes) => {
    assert.equal(bytes, 4);
    throw Object.assign(new Error(notice), { telegramStage: 'cache-budget', code: 'ATTACHMENT_CACHE_BUDGET' });
  } };
  const handle = makeRouter(new Set(['10']), delivered, msg => media.downloadTelegramFiles(msg, {
    token: 'fixture-token', cacheDir: path.join(root, 'files'), fetchImpl, attachmentBudget,
    log: line => logs.push(line),
  }));
  await handle(inbox.inspect(14).update.message, { updateId: 14 });
  assert.deepEqual(calls, ['metadata']);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /stage=cache-budget/);
  assert.equal(delivered.length, 1);
  assert.match(delivered[0][2], /测试 14[\s\S]*附件缓存预算不足/);
  assert.equal(inbox.inspect(14).update.message.text, '测试 14');
});

for (const [caseName, cleanup, globalBytes, groupBytes, free, reason] of [
  ['仅磁盘不足', true, 4096, 4096, 1002, '磁盘预留'],
  ['同时超过磁盘预留与群额度', true, 4096, 128, 1002, '磁盘预留'],
  ['关闭清理且超过群额度', false, 4096, 128, 2000, '逐群上限'],
  ['关闭清理且超过全局额度', false, 128, 4096, 2000, '全局上限'],
]) {
  test(`${caseName}时禁止清理旧图，新附件拒收，原文字照常交付`, async t => {
    const { root, inbox } = fixtureInbox(t);
    const imageDir = path.join(root, 'images'), fileDir = path.join(root, 'files');
    fs.mkdirSync(imageDir);
    const names = Array.from({ length: 128 }, (_, i) => `1--40-${i + 100}-0123456789abcdef.jpg`);
    for (const name of names) fs.writeFileSync(path.join(imageDir, name), 'x');
    const incoming = update(14, group, 10, {
      document: { file_id: 'fixture', file_size: 4, file_name: 'fixture.txt', mime_type: 'text/plain' },
    });
    inbox.receive(incoming);
    const logs = [], calls = [], delivered = [];
    const log = line => logs.push(line);
    const attachmentBudget = createBridgeMediaCache({
      inbox, imageDir, fileDir, cleanup, globalBytes, groupBytes, diskReserveBytes: 1000, log,
      readDisk: () => ({ free, block: 1 }),
    });
    const handle = makeRouter(new Set(['10']), delivered, msg => media.downloadTelegramFiles(msg, {
      token: 'fixture-token', cacheDir: fileDir, attachmentBudget, log,
      fetchImpl: async url => {
        calls.push(url);
        return Response.json({ ok: true, result: { file_size: 4, file_path: 'fixture' } });
      },
    }));
    await handle(inbox.inspect(14).update.message, { updateId: 14 });
    assert.deepEqual(fs.readdirSync(imageDir).sort(), names.sort());
    for (const name of names) assert.equal(fs.readFileSync(path.join(imageDir, name), 'utf8'), 'x');
    assert.deepEqual(fs.readdirSync(fileDir), []);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].endsWith('/getFile'));
    assert.deepEqual(logs.filter(line => line.startsWith('[telegram-media]')), reason === '磁盘预留'
      ? ['[telegram-media] 磁盘预留不足 free_bytes=1002 reserve_bytes=1000 attachment_bytes=4'] : []);
    assert.match(logs.at(-1), new RegExp(`^文件下载失败 stage=cache-budget .*${reason}`));
    assert.equal(delivered.length, 1);
    assert.match(delivered[0][2], new RegExp(`测试 14[\\s\\S]*${reason}`));
    assert.equal(inbox.inspect(14).update.message.text, '测试 14');
  });
}

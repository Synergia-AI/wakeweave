// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
process.env.AGENT_DEPLOY_PROFILE ??= 'example';
require('../../../../apps/shared/install-agent-deploy-profile.js');

const { DurableInbox } = require('../../../../apps/bridge/bridge-inbox-composition.cjs');
const { createBridgeMediaCache } = require('../../../../apps/bridge/bridge-media-cache.cjs');
const { LEGACY_IMAGE_CACHE_ROOTS } = require('../../../../core/durable/durable-image-paths.js');
const { downloadTelegramFiles } = require('../../../../channels/telegram/media/attachment-bot-api.cjs');
const { deployProfile: example } = require('../../../../deploy/profiles/example/index.cjs');
const { installedDeployProfile } = require('../../../../core/contracts/deploy-profile.js');

const noop = () => {};
const budgetError = { code: 'ATTACHMENT_CACHE_BUDGET' };
const message = (chatId, messageId) => ({
  chat: { id: chatId, type: chatId < 0 ? 'group' : 'private' }, message_id: messageId,
});
const cachePath = (dir, chat, id) => path.join(dir, '1-' + chat + '-' + id + '-0123456789abcdef.bin');

function fixture(t, options) {
  const scratch = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'media-budget-contract-'));
  t.after(() => scratch.remove());
  const imageDir = path.join(scratch.path, 'images');
  const fileDir = path.join(scratch.path, 'files');
  for (const dir of [imageDir, fileDir]) fs.mkdirSync(dir);
  const filePath = path.join(scratch.path, 'inbox.jsonl');
  const reopen = () => new DurableInbox({ filePath, log: noop, maxAttempts: 1 });
  const inbox = reopen();
  const create = (source = inbox) => createBridgeMediaCache({
    inbox: source, imageDir, fileDir, log: noop, cleanup: false,
    readDisk: () => ({ free: 1_000_000, block: 1 }), diskReserveBytes: 0, ...options,
  });
  return { create, imageDir, fileDir, inbox, reopen };
}

test('开启清理时按全局最旧回收，保留重启后仍有引用的附件与较新附件', t => {
  const { create, imageDir, fileDir, inbox, reopen } = fixture(t, { cleanup: true, globalBytes: 44, groupBytes: 38 });
  const pending = cachePath(imageDir, -1, 1), dead = cachePath(fileDir, -2, 2);
  const frozenImage = cachePath(imageDir, -3, 3), frozenFile = cachePath(fileDir, -3, 4);
  const edited = cachePath(fileDir, 12, 5), unreferenced = cachePath(fileDir, -4, 6), newer = cachePath(imageDir, -2, 7);
  for (const [index, file] of [pending, dead, frozenImage, frozenFile, edited, unreferenced, newer].entries()) {
    fs.writeFileSync(file, '123456');
    fs.utimesSync(file, 100 + index, 100 + index);
  }
  inbox.receive({ update_id: 1, message: message(-1, 1) });
  inbox.markProcessing(1);
  inbox.receive({ update_id: 2, message: message(-2, 2) });
  assert.equal(inbox.markFailed(2, new Error('保留给人工恢复')).state, 'dead-letter');
  inbox.receive({ update_id: 3, message: message(-3, 30) });
  inbox.markGroupBatch([{ updateId: 3, chatId: '-3', images: [{ path: path.join(LEGACY_IMAGE_CACHE_ROOTS[0], path.basename(frozenImage)) }],
    text: '正文\n本机路径: ' + frozenFile }]);
  inbox.markDone(3);
  inbox.markOperationResult('owner-edit:10:intent', 10, { update: { update_id: 10, edited_message: message(12, 5) }, lane: '12:5' });
  const local = create(reopen());
  const lease = local.reserve(message(-5, 14), fileDir, 8);
  const dest = cachePath(fileDir, -5, 14);
  lease.write(dest, Buffer.from('abcdefgh'), fs.writeFileSync);
  lease.release();
  assert.equal(fs.readFileSync(dest, 'utf8'), 'abcdefgh');
  assert.equal(fs.existsSync(unreferenced), false);
  for (const file of [pending, dead, frozenImage, frozenFile, edited, newer]) assert.ok(fs.existsSync(file), path.basename(file));
});

test('示例档案启用清理，逐群上限只移除此群最旧的无引用文件', t => {
  assert.equal(example.attachmentCache?.cleanup, true);
  const cleanup = installedDeployProfile() === example ? undefined : example.attachmentCache.cleanup;
  const { create, imageDir, fileDir, inbox } = fixture(t, { cleanup, globalBytes: 40, groupBytes: 18 });
  const other = cachePath(fileDir, -2, 1);
  const protectedFile = cachePath(imageDir, -1, 2);
  const first = cachePath(fileDir, -1, 3);
  const rest = cachePath(imageDir, -1, 4);
  for (const [index, file] of [other, protectedFile, first, rest].entries()) {
    fs.writeFileSync(file, '123456');
    fs.utimesSync(file, 100 + index, 100 + index);
  }
  inbox.receive({ update_id: 2, message: message(-1, 2) });
  create().reserve(message(-1, 5), imageDir, 6).release();
  assert.equal(fs.existsSync(first), false);
  for (const file of [other, protectedFile, rest]) assert.equal(fs.readFileSync(file, 'utf8'), '123456');
});

for (const [reason, limits] of [
  ['逐群上限', { globalBytes: 12, groupBytes: 6 }],
  ['全局上限', { globalBytes: 6, groupBytes: 12 }],
]) {
  test(`关闭清理时${reason}拒收且旧文件逐字节保留`, t => {
    const { create, imageDir, fileDir } = fixture(t, limits);
    const old = cachePath(imageDir, -1, 1);
    fs.writeFileSync(old, '123456');
    assert.throws(() => create().reserve(message(-1, 2), fileDir, 4), { ...budgetError, message: new RegExp(reason) });
    assert.equal(fs.readFileSync(old, 'utf8'), '123456');
    assert.deepEqual(fs.readdirSync(fileDir), []);
  });

  test(`关闭清理时人工迁走旧文件，原预算对象能复核${reason}`, t => {
    const { create, imageDir, fileDir } = fixture(t, limits);
    const old = cachePath(imageDir, -1, 1);
    const kept = cachePath(fileDir, -1, 2);
    fs.writeFileSync(old, '1234');
    fs.writeFileSync(kept, '56');
    const local = create();
    assert.throws(() => local.reserve(message(-1, 3), imageDir, 4), { ...budgetError, message: new RegExp(reason) });
    fs.renameSync(old, path.join(path.dirname(imageDir), 'archived'));
    local.reserve(message(-1, 4), imageDir, 4).release();
    assert.equal(fs.readFileSync(kept, 'utf8'), '56');
    assert.equal(fs.readFileSync(path.join(path.dirname(imageDir), 'archived'), 'utf8'), '1234');
    assert.deepEqual(fs.readdirSync(imageDir), []);
  });
}

test('缓存额度重盘点有节流，盘面触线时跳过重盘点', t => {
  let clock = 100, free = 100;
  const { create, imageDir, fileDir } = fixture(t, {
    globalBytes: 4, groupBytes: 4, diskReserveBytes: 20, readDisk: () => ({ free, block: 1 }),
  });
  fs.writeFileSync(cachePath(imageDir, -1, 1), '1234');
  t.mock.method(performance, 'now', () => clock);
  const readdir = fs.readdirSync;
  let inventories = 0;
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === imageDir) inventories++;
    return readdir(dir, ...args);
  });
  const local = create();
  const reserve = () => local.reserve(message(-1, 2), fileDir, 1);
  assert.throws(reserve, { ...budgetError, message: /逐群/ });
  assert.equal(inventories, 1);
  assert.throws(reserve, { ...budgetError, message: /逐群/ });
  clock += 1999;
  for (let i = 0; i < 3; i++) assert.throws(reserve, { ...budgetError, message: /逐群/ });
  assert.equal(inventories, 2);
  clock++;
  free = 20;
  assert.throws(reserve, { ...budgetError, message: /磁盘预留/ });
  assert.equal(inventories, 2);
  free = 100;
  assert.throws(reserve, { ...budgetError, message: /逐群/ });
  assert.equal(inventories, 3);
});

test('图片与文件共用额度，逐群隔离，未完成预留参与并发记账', t => {
  const { create, imageDir, fileDir, inbox, reopen } = fixture(t, { globalBytes: 13, groupBytes: 8 });
  const local = create();
  const image = message(-1, 1), file = message(-1, 2), secondGroup = message(-2, 3);
  inbox.receive({ update_id: 1, message: image });
  const first = local.reserve(image, imageDir, 6);
  assert.throws(() => local.reserve(file, fileDir, 3), { ...budgetError, message: /逐群/ });
  const second = local.reserve(secondGroup, fileDir, 6);
  assert.throws(() => local.reserve(message(10, 9), fileDir, 2), { ...budgetError, message: /全局/ });
  first.write(cachePath(imageDir, -1, 1), Buffer.from('abcde'), fs.writeFileSync);
  first.release();
  second.release();
  const next = local.reserve(file, fileDir, 3);
  next.release();
  const restarted = create(reopen());
  assert.throws(() => restarted.reserve(file, fileDir, 4), { ...budgetError, message: /逐群/ });
});

test('写入前复查实际字节及磁盘预留，失败释放额度，记录继续可读', t => {
  let free = 100;
  const { create, fileDir, inbox } = fixture(t, {
    cleanup: true, globalBytes: 25, groupBytes: 25, diskReserveBytes: 80, readDisk: () => ({ free, block: 4 }),
  });
  const old = cachePath(fileDir, -2, 1);
  fs.writeFileSync(old, '123456');
  const pending = message(-1, 1);
  inbox.receive({ update_id: 1, message: pending });
  const local = create();
  const lease = local.reserve(pending, fileDir, 12);
  const dest = cachePath(fileDir, -1, 1);
  free = 92;
  assert.throws(() => lease.write(dest, Buffer.alloc(13), fs.writeFileSync), { ...budgetError, message: /磁盘预留/ });
  assert.equal(fs.existsSync(dest), false);
  assert.equal(fs.readFileSync(old, 'utf8'), '123456');
  lease.release();
  free = 88;
  const next = local.reserve(pending, fileDir, 8);
  next.write(dest, Buffer.alloc(8), fs.writeFileSync);
  next.release();
  assert.equal(inbox.inspect(1).update.message.message_id, 1);
});

test('单件网络失败归还额度，下一件可以下载并落盘', async t => {
  const { create, fileDir } = fixture(t, { globalBytes: 8, groupBytes: 8 });
  const local = create();
  const input = { ...message(-1, 1), document: { file_id: 'one', file_name: 'file.txt', file_size: 8 } };
  let fail = true;
  const fetchImpl = async url => {
    if (url.endsWith('/getFile')) return Response.json({ ok: true, result: { file_size: 8, file_path: 'one' } });
    if (fail) throw new Error('合成下载失败');
    return new Response('12345678');
  };
  const args = { cacheDir: fileDir, attachmentBudget: local, token: 'fixture-token', fetchImpl };
  const logs = [];
  const failure = await downloadTelegramFiles(input, { ...args, log: line => logs.push(line) });
  assert.match(failure.notes[0], /文件下载失败/);
  assert.doesNotMatch(JSON.stringify([failure.notes, logs]), /合成下载失败|fixture-token/);
  fail = false;
  assert.equal((await downloadTelegramFiles({ ...input, message_id: 2 }, args)).files[0].fileSize, 8);
});

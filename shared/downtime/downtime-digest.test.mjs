// SPDX-License-Identifier: AGPL-3.0-only
// 停机补读生成器的合同测试（node --test shared/downtime-digest.test.mjs）。
// 只写临时目录，结束后比对 shared/ 目录增量为 0（7/27 教训：测试必须检查善后）。
import cast from '../test-fixtures/fictional-cast.cjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CATEGORIES, buildDigest, classifyUpdate, renderContent, formatCst, compactCst, parseWindow, resolveChatId, validateScope,
  loadScope, verifyDigest, crossCheck, readRawUpdateArchive, readSessionDurableInbox, writeDigestFiles, loadDigestFiles,
  sha256, DigestError, DigestScopeError, MalformedLineError, DISPOSITION,
} from './downtime-digest.mjs';

const { rawArchive: rawArchiveBridge, durableInbox: durableInboxBridge } = cast.exampleBridgeIds;

const SHARED_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOME = '-1009000000001';
const HOME2 = '-1009000000004';
const LOUNGE = '-1009000000002';
const EXTERNAL = '-1009000000003';
const OLD_HOME2 = '-9000000005';
const UNKNOWN = '-1009999999999';

const OWNER_ID = 9000000001;
const scope = {
  version: 1,
  owner: { id: OWNER_ID, label: cast.owner, marker: '★' },
  chats: {
    [HOME]: { title: cast.homeTitle, category: 'home' },
    [HOME2]: { title: cast.secondaryHomeTitle, category: 'home' },
    [LOUNGE]: { title: cast.loungeTitle, category: 'lounge' },
    [EXTERNAL]: { title: cast.externalTitle, category: 'external' },
  },
  aliases: { [OLD_HOME2]: HOME2 },
};

const sec = iso => Math.floor(Date.parse(iso) / 1000);
const WINDOW = { start: '2026-09-04T21:47+08:00', end: '2026-09-05T22:53+08:00' };
const T = {
  before: sec('2026-09-04T21:46:59+08:00'),
  start: sec('2026-09-04T21:47:00+08:00'),
  mid: sec('2026-09-05T20:18:00+08:00'),
  lastIn: sec('2026-09-05T22:52:59+08:00'),
  end: sec('2026-09-05T22:53:00+08:00'),
};

let updateSeq = 1000;
const msg = ({ chatId = HOME, type = 'supergroup', title = 'x', msgId, date = T.mid, from = { id: OWNER_ID, is_bot: false, first_name: cast.ownerSender }, text, extra = {} }) => ({
  update_id: updateSeq++,
  message: { message_id: msgId, from, chat: { id: Number(chatId), type, title }, date, ...(text === undefined ? {} : { text }), ...extra },
});

const build = (updates, overrides = {}) => buildDigest({ updates, window: WINDOW, scope, persona: cast.digestPersona, bridge: cast.digestBridge, ...overrides });

const tmpDirs = [];
const mkTmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'downtime-digest-')); tmpDirs.push(d); return d; };
let sharedBefore;
before(() => { sharedBefore = fs.readdirSync(SHARED_DIR).sort(); });
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
  assert.deepEqual(fs.readdirSync(SHARED_DIR).sort(), sharedBefore, '测试不得在 shared/ 留下任何文件');
});

test('时间：东八区纯算术换算、窗口必须带时区偏移', () => {
  assert.equal(formatCst(T.mid), '09-05 20:18');
  assert.equal(formatCst(T.mid, { withYear: true }), '2026-09-05 20:18');
  assert.equal(compactCst(T.start), '20260904T2147');
  const win = parseWindow(WINDOW);
  assert.equal(win.durationLabel, '25 小时 06 分');
  assert.equal(win.durationHours, 25.1);
  assert.throws(() => parseWindow({ start: '2026-09-04T21:47', end: WINDOW.end }), DigestError);
  assert.throws(() => parseWindow({ start: WINDOW.end, end: WINDOW.start }), /晚于/);
});

test('台账：合法性校验、别名解析、示例台账文件可加载', () => {
  assert.throws(() => validateScope({ chats: { [HOME]: { title: 'x', category: '家' } } }), /category 非法/);
  assert.throws(() => validateScope({ chats: {}, aliases: { '-1': '-2' } }), /未登记/);
  assert.throws(() => validateScope({ chats: {}, owner: { id: '9000000001', marker: '★' } }), /owner/);
  assert.equal(resolveChatId(OLD_HOME2, scope), HOME2);
  assert.equal(resolveChatId(-1009000000001, scope), HOME);
  const example = loadScope(path.join(SHARED_DIR, 'examples', 'catchup-scope.json'));
  assert.equal(example.chats['-1009000000002'].category, 'lounge');
  assert.equal(example.chats['-1009000000004'].category, 'home', '分会场应归入内部群');
  assert.equal(example.chats['-1009000000003'].category, 'external');
  assert.equal(resolveChatId('-9000000004', example), '-1009000000001', '旧群号应映射到主群');
  assert.deepEqual([example.owner.id, example.owner.marker], [OWNER_ID, '★'], '示例台账应保留操作者编号和标记');
  assert.match(example.sha256, /^[0-9a-f]{64}$/);
});

test('分类：非 message / 私聊 / 外群 / 未分类 / 空服务消息 / 正文 / 媒体标记', () => {
  assert.equal(classifyUpdate({ update_id: 1, callback_query: { id: 'x' } }, scope).reason, 'nonMessage');
  assert.equal(classifyUpdate(msg({ chatId: 42, type: 'private', msgId: 1, text: 'hi' }), scope).reason, 'private');
  assert.equal(classifyUpdate(msg({ chatId: EXTERNAL, msgId: 1, text: 'hi' }), scope).reason, 'external');
  const unknown = classifyUpdate(msg({ chatId: UNKNOWN, title: '谜之群', msgId: 1, text: 'hi' }), scope);
  assert.equal(unknown.reason, 'unclassified');
  assert.equal(unknown.title, '谜之群');
  assert.equal(classifyUpdate(msg({ msgId: 1, extra: { new_chat_members: [{ id: 9 }] } }), scope).reason, 'empty');
  const item = classifyUpdate(msg({ chatId: OLD_HOME2, msgId: 7, text: '到家了' }), scope);
  assert.equal(item.kind, 'item');
  assert.equal(item.chatId, HOME2, '旧 id 经别名归到新 id');
  assert.equal(item.chatTitle, cast.secondaryHomeTitle);
  assert.equal(renderContent({ text: '正文', photo: [{}] }), '正文');
  assert.equal(renderContent({ photo: [{}], caption: '看图' }), '〔照片〕看图');
  assert.equal(renderContent({ photo: [{}] }), '〔照片〕');
  assert.equal(renderContent({ sticker: { emoji: '😹' } }), '〔贴纸 😹〕');
  assert.equal(renderContent({ document: { file_name: 'a.pdf' } }), '〔文件 a.pdf〕');
  assert.equal(renderContent({ pinned_message: {} }), null);
  assert.equal(renderContent({ text: '' }), null);
});

test('窗口边界：start 含、end 不含；窗外与无时间戳分别计数', () => {
  const r = build([
    msg({ msgId: 1, date: T.before, text: '窗前' }),
    msg({ msgId: 2, date: T.start, text: '正好开始' }),
    msg({ msgId: 3, date: T.lastIn, text: '最后一秒' }),
    msg({ msgId: 4, date: T.end, text: '正好结束' }),
    { update_id: 5, callback_query: { id: 'c' } },
  ]);
  assert.deepEqual(r.items.map(i => i.messageId), [2, 3]);
  assert.equal(r.manifest.excluded.outsideWindow, 2);
  assert.equal(r.manifest.excluded.undated, 1);
  assert.equal(r.manifest.scannedUpdates, 5);
});

test('exactly-once：同一条消息换 update_id 重来只算一次并计 duplicate', () => {
  const a = msg({ msgId: 10, text: '一次' });
  const b = { ...a, update_id: a.update_id + 500 };
  const r = build([a, b, a]);
  assert.equal(r.items.length, 1);
  assert.equal(r.manifest.excluded.duplicate, 2);
  assert.equal(r.manifest.eligibleSourceCount, 1);
  assert.equal(r.manifest.digestItemCount, 1);
  assert.equal(r.items[0].sourceKey, `${a.update_id}:${HOME}:10`);
});

test('未分类群出现在窗口内 → 整份拒绝生成', () => {
  assert.throws(() => build([msg({ msgId: 1, text: 'ok' }), msg({ chatId: UNKNOWN, title: '谜之群', msgId: 2, text: '?' })]),
    err => err instanceof DigestScopeError && /谜之群/.test(err.message) && err.unclassified.length === 1);
});

test('渲染与 manifest：章节顺序、行格式、计数、hash、token 估算、确定性', () => {
  const updates = [
    msg({ chatId: LOUNGE, title: '访客群', msgId: 1, date: T.mid + 60, from: { id: 2, is_bot: true, first_name: cast.botSender }, text: '机器人报到' }),
    msg({ chatId: HOME2, msgId: 1, date: T.mid, text: '样例活动已开始\n请到分会场签到' }),
    msg({ chatId: HOME, msgId: 9, date: T.mid + 120, text: '主群一句' }),
    msg({ chatId: EXTERNAL, msgId: 1, date: T.mid, text: '外群' }),
    msg({ chatId: 77, type: 'private', msgId: 1, date: T.mid, text: '私聊' }),
  ];
  const r = build(updates, { source: { kind: 'test', paths: ['memory'] } });
  assert.equal(r.digestId, `${cast.digestBridge}-20260904T2147-20260905T2253`);
  assert.equal(r.items.length, 3);
  assert.deepEqual(r.manifest.chats.map(c => c.title), [cast.homeTitle, cast.secondaryHomeTitle, cast.loungeTitle], '内部群按台账顺序在前，访客群最后');
  assert.deepEqual(r.manifest.chats.map(c => [c.count, c.humanCount, c.ownerCount]), [[1, 1, 1], [1, 1, 1], [1, 0, 0]]);
  assert.equal(r.manifest.ownerMessages, 2);
  assert.deepEqual(r.manifest.owner, { id: OWNER_ID, label: cast.owner, marker: '★' });
  assert.equal(sha256(r.text.match(new RegExp(`^【桥自动打包的停机补读 · 不是 (?<owner>[^ ]+) 手打】\\ndigest-id: ${cast.digestBridge}-20260904T2147-20260905T2253\\n`, ""))?.groups.owner ?? ''), cast.defaultOwnerHash);
  assert.match(r.text, new RegExp(`共 3 条（${CATEGORIES.home} 2 条 \\+ ${CATEGORIES.lounge} 1 条），其中 ${cast.owner} 本人 2 条（行首标 ★）。`, ""));
  assert.equal(sha256(r.text.match(new RegExp(`外群 1 条按 (?<owner>[^ ]+) 指示弃掉不读`, ""))?.groups.owner ?? ''), cast.defaultOwnerHash);
  assert.match(r.text, new RegExp(String.raw`【${cast.secondaryHomeTitle}】1 条（人类 1 条，${cast.owner} 1 条）  09-05 20:18 → 09-05 20:18 东八区\n─+\n09-05 20:18  ★${cast.ownerSender}：样例活动已开始\n请到分会场签到\n`));
  assert.match(r.text, new RegExp(String.raw`09-05 20:19  ${cast.botSender}：机器人报到\n`), 'bot 不带 owner 标记');
  assert.equal(r.items.find(i => i.sender === cast.botSender).isOwner, false);
  assert.equal(r.items.find(i => i.chatTitle === cast.secondaryHomeTitle).senderId, OWNER_ID);
  const noOwner = buildDigest({ updates, window: WINDOW, scope: { ...scope, owner: undefined }, persona: cast.digestPersona, bridge: cast.digestBridge });
  assert.match(noOwner.text, new RegExp(String.raw`09-05 20:18  ${cast.ownerSender}：样例活动已开始`), '台账没有 owner 时不加标记');
  assert.equal(noOwner.manifest.owner, null);
  assert.equal(r.manifest.excluded.external, 1);
  assert.equal(r.manifest.excluded.private, 1);
  assert.equal(r.manifest.digestSha256, sha256(r.text));
  assert.equal(r.manifest.codePoints, [...r.text].length);
  assert.equal(r.manifest.estimatedTokens, Math.ceil(r.manifest.codePoints / 1.33));
  assert.equal(r.manifest.status, 'unread');
  assert.equal(r.items[0].disposition, DISPOSITION.included);
  assert.equal(r.manifest.source.kind, 'test');
  const again = build(updates, { source: { kind: 'test', paths: ['memory'] } });
  assert.equal(again.manifest.sourceIdsSha256, r.manifest.sourceIdsSha256);
  assert.equal(again.manifest.digestSha256, r.manifest.digestSha256);
  assert.ok(crossCheck(r, again).ok);
  assert.ok(verifyDigest(r).ok);
});

test('verifyDigest / crossCheck 抓得住篡改、漏条、重条', () => {
  const u1 = msg({ msgId: 1, text: 'a' });
  const u2 = msg({ msgId: 2, text: 'b' });
  const r = build([u1, u2]);
  assert.ok(verifyDigest(r).ok);
  const tampered = verifyDigest({ ...r, text: r.text.replace('a\n', 'A\n') });
  assert.ok(!tampered.ok && tampered.problems.some(p => /digestSha256/.test(p)));
  const dropped = verifyDigest({ ...r, items: r.items.slice(1) });
  assert.ok(!dropped.ok && dropped.problems.some(p => /eligibleSourceCount/.test(p)));
  const doubled = verifyDigest({ ...r, items: [...r.items, r.items[0]] });
  assert.ok(!doubled.ok && doubled.problems.some(p => /重复 sourceKey/.test(p)));
  const rebuilt = build([u1]);
  const cc = crossCheck(r, rebuilt);
  assert.ok(!cc.ok && /重建多出 0 条、既有多出 1 条/.test(cc.problems[0]), cc.problems.join('；'));
});

test(`${cast.digestPersona} raw.jsonl 适配器：正常读取；坏行、缺 update、末行不完整都 fail-closed`, () => {
  const dir = mkTmp();
  const good = path.join(dir, 'raw.jsonl');
  const rows = [msg({ msgId: 1, text: 'x' }), msg({ msgId: 2, text: 'y' })].map(u => JSON.stringify({ archivedAt: '2026-09-05T14:25:54.708Z', updateId: u.update_id, update: u }));
  fs.writeFileSync(good, rows.join('\n') + '\n');
  const r = readRawUpdateArchive(good);
  assert.equal(r.updates.length, 2);
  assert.equal(r.updates[1].line, 2);
  assert.equal(r.source.kind, `${rawArchiveBridge}-raw-jsonl`);
  assert.equal(r.source.linesRead, 2);

  const bad = path.join(dir, 'bad.jsonl');
  fs.writeFileSync(bad, rows[0] + '\n{not json\n' + rows[1] + '\n');
  assert.throws(() => readRawUpdateArchive(bad), err => err instanceof MalformedLineError && err.line === 2);
  const noUpdate = path.join(dir, 'noupdate.jsonl');
  fs.writeFileSync(noUpdate, '{"archivedAt":"x"}\n');
  assert.throws(() => readRawUpdateArchive(noUpdate), /缺少 update/);
  const truncated = path.join(dir, 'truncated.jsonl');
  fs.writeFileSync(truncated, rows[0] + '\n' + rows[1].slice(0, 40));
  assert.throws(() => readRawUpdateArchive(truncated), /末行未以换行结束/);
});

test(`${cast.inboxPersona} durable-inbox 适配器：跨 session 目录、pending+done、搬运瞬间重复、坏文件 fail-closed`, () => {
  const root = mkTmp();
  const write = (session, sub, key, record) => {
    const dir = path.join(root, session, sub);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${sha256(key)}.json`), JSON.stringify(record));
  };
  const u1 = msg({ msgId: 1, text: '老 session 的' });
  const u2 = msg({ msgId: 2, text: '新 session 的' });
  const u3 = msg({ msgId: 3, text: '搬运中' });
  write('aaa', 'done', String(u1.update_id), { key: String(u1.update_id), payload: u1, createdAt: 1000, status: 'done' });
  write('bbb', 'pending', String(u2.update_id), { key: String(u2.update_id), payload: u2, createdAt: 3000, status: 'pending' });
  write('bbb', 'pending', String(u3.update_id), { key: String(u3.update_id), payload: u3, createdAt: 2000, status: 'pending' });
  write('bbb', 'done', String(u3.update_id), { key: String(u3.update_id), payload: u3, createdAt: 2000, status: 'done' });
  fs.mkdirSync(path.join(root, 'bbb', 'files'), { recursive: true });
  const r = readSessionDurableInbox(root);
  assert.deepEqual(r.sessions, ['aaa', 'bbb']);
  assert.equal(r.filesRead, 4);
  assert.equal(r.duplicateRecords, 1);
  assert.deepEqual(r.updates.map(x => x.update.message.message_id), [1, 3, 2], '按 createdAt 排序');
  const digest = buildDigest({ updates: r.updates, window: WINDOW, scope, persona: cast.inboxPersona, bridge: cast.inboxBridge, source: r.source });
  assert.equal(digest.items.length, 3);
  assert.equal(digest.manifest.source.kind, `${durableInboxBridge}-durable-inbox`);

  fs.writeFileSync(path.join(root, 'bbb', 'done', 'broken.json'), '{');
  assert.throws(() => readSessionDurableInbox(root), MalformedLineError);
  fs.rmSync(path.join(root, 'bbb', 'done', 'broken.json'));
  fs.writeFileSync(path.join(root, 'bbb', 'done', 'nopayload.json'), JSON.stringify({ key: '1', createdAt: 1 }));
  assert.throws(() => readSessionDurableInbox(root), /缺少 payload/);
  assert.throws(() => readSessionDurableInbox(path.join(root, 'nope')), /不存在/);
});

test('落盘：三件产物、幂等不重写、内容变化拒绝覆盖、force 覆盖、回读校验', () => {
  const out = mkTmp();
  const r = build([msg({ msgId: 1, text: 'a' })]);
  const first = writeDigestFiles(r, out);
  assert.ok(first.written);
  assert.deepEqual(fs.readdirSync(out).sort(), [`${r.digestId}.items.jsonl`, `${r.digestId}.manifest.json`, `${r.digestId}.txt`]);
  const manifestOnDisk = JSON.parse(fs.readFileSync(first.files.manifest, 'utf8'));
  assert.deepEqual(manifestOnDisk.files, { text: `${r.digestId}.txt`, items: `${r.digestId}.items.jsonl`, manifest: `${r.digestId}.manifest.json` });

  // 模拟步骤 2 标记已读后再次生成：内容一致 → 不写，已读状态保住
  manifestOnDisk.status = 'read';
  fs.writeFileSync(first.files.manifest, JSON.stringify(manifestOnDisk));
  const second = writeDigestFiles(r, out);
  assert.equal(second.written, false);
  assert.equal(second.reason, 'identical');
  assert.equal(JSON.parse(fs.readFileSync(first.files.manifest, 'utf8')).status, 'read');

  const changed = build([msg({ msgId: 1, text: 'a' }), msg({ msgId: 2, text: 'b' })]);
  assert.equal(changed.digestId, r.digestId, '同窗口同桥 id 恒定');
  assert.throws(() => writeDigestFiles(changed, out), /拒绝覆盖/);
  const forced = writeDigestFiles(changed, out, { force: true });
  assert.ok(forced.written);

  const loaded = loadDigestFiles(forced.files.manifest);
  assert.equal(loaded.items.length, 2);
  assert.ok(verifyDigest(loaded).ok);
  assert.ok(crossCheck(loaded, changed).ok);
  assert.equal(loaded.manifest.status, 'unread');
});

// SPDX-License-Identifier: AGPL-3.0-only
// 中央控制事务的合同测试（node --test shared/downtime-control.test.mjs）。
// 以临时目录模拟部署根，只读写合成的停机真源和桥目录。
import identity from '../../core/contracts/runtime-identity.cjs';
import cast from '../test-fixtures/fictional-cast.cjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  pauseBridge, resumeBridge, bridgeStatus, classifyRecovery, sanitizeReason, readJournal, controlPaths,
  formatPauseReply, formatResumeReply, formatStatusReply, COMMAND_TARGETS, CATCHUP_THRESHOLD_HOURS,
} from './downtime-control.mjs';
import { DowntimeError, loadJson, sha256, TRUTH_SCHEMA } from './downtime-status.mjs';
import { PauseGate, PAUSE_FILE, RESUME_FILE, OBSERVED_FILE } from './downtime-gate.mjs';

const { rawArchive: rawArchiveBridge, durableInbox: durableInboxBridge, replay: replayBridge, unsupported: unsupportedBridge } = cast.exampleBridgeIds;

const SHARED_DIR = path.dirname(fileURLToPath(import.meta.url));
const REAL_ROOT = path.resolve(SHARED_DIR, '..');
const tmpDirs = [];
let rootBefore;
before(() => { rootBefore = fs.readdirSync(REAL_ROOT).sort(); });
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
  assert.deepEqual(fs.readdirSync(REAL_ROOT).sort(), rootBefore, '测试不得在工作区根留下文件');
});

const T0 = Date.parse('2026-09-06T22:00:00+08:00');
const OWNER = 9000000001;

function fixtureRoot({ records = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'downtime-control-'));
  tmpDirs.push(root);
  fs.mkdirSync(path.join(root, 'shared'));
  const profiles = loadJson(path.join(SHARED_DIR, 'examples', 'bridge-profiles.json'));
  for (const [id, p] of Object.entries(profiles.bridges)) if (p.controlDir) p.controlDir = `ctl/${id}`;
  // 各桥目录在夹具里都「住在本机」；render 对本机没有的目录只报 dir-absent 不写守卫
  for (const p of Object.values(profiles.bridges)) fs.mkdirSync(path.join(root, p.dir), { recursive: true });
  fs.writeFileSync(path.join(root, 'shared', 'downtime-bridge-profiles.json'), JSON.stringify(profiles));
  fs.copyFileSync(path.join(SHARED_DIR, 'examples', 'catchup-scope.json'), path.join(root, 'shared', 'downtime-catchup-scope.json'));
  fs.writeFileSync(path.join(root, 'downtime.json'), JSON.stringify({ schema: TRUTH_SCHEMA, updatedAt: 'x', records }));
  return root;
}
const msg = (id, chatId, dateIso, text, from = { id: OWNER, is_bot: false, first_name: cast.owner }) => ({
  update: { update_id: id, message: { message_id: id, from, chat: { id: Number(chatId), type: 'supergroup', title: 't' }, date: Math.floor(Date.parse(dateIso) / 1000), text } },
  archivedAt: dateIso,
});
const fakeReaders = {
  [rawArchiveBridge]: () => ({
    updates: [
      msg(1, '-1009000000001', '2026-09-06T23:00+08:00', '停机期间说的'),
      msg(2, '-1009000000002', '2026-09-07T03:00+08:00', '访客群的'),
      msg(3, '-1009000000003', '2026-09-07T03:10+08:00', '外群的'),
      msg(4, '-1009000000001', '2026-09-01T00:00+08:00', '窗口外'),
    ],
    source: { kind: 'test', paths: ['memory'] },
  }),
};
const guardPath = (root, dir) => path.join(root, dir, 'paused.md');

test('常量与工具：目标白名单、6 小时固定、reason 清洗、分类器', () => {
  assert.deepEqual([...COMMAND_TARGETS], [rawArchiveBridge, durableInboxBridge, replayBridge]);
  assert.equal(CATCHUP_THRESHOLD_HOURS, 6);
  assert.equal(sanitizeReason('  额度\n没了\u0000  ok '), '额度 没了 ok');
  assert.equal(sanitizeReason('x'.repeat(300)).length, 201);
  assert.equal(sanitizeReason(42), '');
  assert.equal(classifyRecovery({ since: '2026-09-06T10:00+08:00', now: Date.parse('2026-09-06T16:00+08:00') }).mode, 'replay', '正好 6 小时按 replay');
  assert.equal(classifyRecovery({ since: '2026-09-06T10:00+08:00', now: Date.parse('2026-09-06T16:00:01+08:00') }).mode, 'digest');
});

test('pause：写 PAUSED.json → 真源记录 → 状态页与守卫文件 → journal；幂等；已暂停 noop；非法目标/空理由拒绝', async () => {
  const root = fixtureRoot();
  const via = { kind: 'telegram', updateId: 1001, userId: OWNER, chatId: OWNER };
  const r = await pauseBridge({ target: rawArchiveBridge, reason: '额度用完了', requestedVia: via, now: T0, root });
  assert.equal(r.status, 'paused');
  assert.equal(r.recordId, `dt-20260906-${rawArchiveBridge}`);
  const pause = JSON.parse(fs.readFileSync(path.join(root, `ctl/${rawArchiveBridge}`, PAUSE_FILE), 'utf8'));
  assert.deepEqual([pause.recordId, pause.target, pause.reason, pause.pausedAt], [`dt-20260906-${rawArchiveBridge}`, rawArchiveBridge, '额度用完了', '2026-09-06T22:00:00+08:00']);
  const truth = loadJson(path.join(root, 'downtime.json'));
  const rec = truth.records.find(x => x.id === `dt-20260906-${rawArchiveBridge}`);
  assert.deepEqual([rec.state, rec.pauseMode, rec.disabledUnits, sha256(rec.decidedBy)], ['paused', 'gate', [], cast.defaultOwnerHash]);
  assert.match(fs.readFileSync(path.join(root, 'DOWNTIME_STATUS.md'), 'utf8'), new RegExp(String.raw`${cast.digestPersona}\*\* \| ⏸ \*\*停机中\*\*`));
  assert.match(fs.readFileSync(guardPath(root, `bridges/${rawArchiveBridge}`), 'utf8'), /^<!-- GENERATED/);
  assert.deepEqual(readJournal(controlPaths(root)).map(e => e.phase), ['pausing', 'paused']);
  assert.match(formatPauseReply(r), new RegExp(`已暂停生成（dt-20260906-${rawArchiveBridge}）`, ""));

  const again = await pauseBridge({ target: rawArchiveBridge, reason: '重复', requestedVia: via, now: T0 + 1000, root });
  assert.equal(again.idempotent, true);
  assert.equal(again.recordId, `dt-20260906-${rawArchiveBridge}`);
  assert.equal(loadJson(path.join(root, 'downtime.json')).records.length, 1, '重复 update 不产生第二条记录');

  const other = await pauseBridge({ target: rawArchiveBridge, reason: '再停', requestedVia: { kind: 'cli' }, now: T0 + 2000, root });
  assert.equal(other.status, 'already-paused');
  assert.equal(readJournal(controlPaths(root)).at(-1).phase, 'noop');

  await assert.rejects(pauseBridge({ target: unsupportedBridge, reason: 'x', root }), err => err instanceof DowntimeError && err.code === 'bad-target');
  await assert.rejects(pauseBridge({ target: replayBridge, reason: '   ', root }), /需要理由/);
  assert.ok(!fs.existsSync(path.join(root, `ctl/${replayBridge}`, PAUSE_FILE)));
});

test('resume ≤ 6h：replay 模式，不生成 digest；RESUME.json 先写、PAUSED 后删；记录 resumed；守卫撤销', async () => {
  const root = fixtureRoot();
  await pauseBridge({ target: replayBridge, reason: '试一下', now: T0, root });
  const r = await resumeBridge({ target: replayBridge, now: T0 + 2 * 3600_000, root, readers: {} });
  assert.deepEqual([r.status, r.mode, r.pausedHours, r.digestId], ['resumed', 'replay', 2, null]);
  const resume = JSON.parse(fs.readFileSync(path.join(root, `ctl/${replayBridge}`, RESUME_FILE), 'utf8'));
  assert.deepEqual([resume.mode, resume.recordId, resume.window.start], ['replay', `dt-20260906-${replayBridge}`, '2026-09-06T22:00:00+08:00']);
  assert.ok(!fs.existsSync(path.join(root, `ctl/${replayBridge}`, PAUSE_FILE)));
  const rec = loadJson(path.join(root, 'downtime.json')).records[0];
  assert.deepEqual([rec.state, rec.recoveryMode, rec.until], ['resumed', 'replay', '2026-09-07T00:00:00+08:00']);
  assert.ok(!fs.existsSync(guardPath(root, `bridges/${replayBridge}`)), '守卫文件随恢复撤销');
  assert.ok(!fs.existsSync(path.join(root, 'downtime-digests')));
  assert.match(formatResumeReply(r), /未超过 6 小时：正常回放/);
  const noop = await resumeBridge({ target: replayBridge, now: T0, root, readers: {} });
  assert.equal(noop.status, 'not-paused');
});

test('resume > 6h：digest 模式，按停机窗口从归档生成补读，回复带 /catchup 编号', async () => {
  const root = fixtureRoot();
  await pauseBridge({ target: rawArchiveBridge, reason: '额度', now: T0, root });
  fs.writeFileSync(path.join(root, `ctl/${rawArchiveBridge}`, OBSERVED_FILE), JSON.stringify({ recordId: `dt-20260906-${rawArchiveBridge}`, offset: 500, effectiveFromUpdateId: 499 }));
  const now = T0 + 7 * 3600_000;
  const r = await resumeBridge({ target: rawArchiveBridge, requestedVia: { kind: 'telegram', updateId: 2002, userId: OWNER }, now, root, readers: fakeReaders });
  assert.deepEqual([r.status, r.mode, r.pausedHours, r.digestId], ['resumed', 'digest', 7, `${rawArchiveBridge}-20260906T2200-20260907T0500`]);
  assert.deepEqual([r.digestSummary.items, r.digestSummary.owner, r.digestSummary.external], [2, 2, 1], '窗口内内部群+访客群 2 条，外群 1 条弃读，窗口外不算');
  const files = fs.readdirSync(path.join(root, 'downtime-digests')).sort();
  assert.deepEqual(files, [`${rawArchiveBridge}-20260906T2200-20260907T0500.items.jsonl`, `${rawArchiveBridge}-20260906T2200-20260907T0500.manifest.json`, `${rawArchiveBridge}-20260906T2200-20260907T0500.txt`]);
  const rec = loadJson(path.join(root, 'downtime.json')).records[0];
  assert.equal(rec.digestId, r.digestId);
  assert.equal(rec.observedAtStop.offset, 500);
  assert.match(rec.stateAtResume[1], /offset=500，effectiveFromUpdateId=499/);
  const resume = JSON.parse(fs.readFileSync(path.join(root, `ctl/${rawArchiveBridge}`, RESUME_FILE), 'utf8'));
  assert.deepEqual([resume.mode, resume.digestId, resume.observed.offset], ['digest', r.digestId, 500]);
  assert.match(formatResumeReply(r), new RegExp(`\\/catchup ${rawArchiveBridge}-20260906T2200-20260907T0500`, ""));
  const dup = await resumeBridge({ target: rawArchiveBridge, requestedVia: { kind: 'telegram', updateId: 2002, userId: OWNER }, now: now + 5000, root, readers: fakeReaders });
  assert.equal(dup.idempotent, true);
  assert.equal(dup.digestId, r.digestId);
});

test('resume > 6h 但 digest 生成失败：仍恢复，但状态 resumed-partial、journal 记 digest-error、回复不说「完成」', async () => {
  const root = fixtureRoot();
  await pauseBridge({ target: durableInboxBridge, reason: '额度', now: T0, root });
  const r = await resumeBridge({ target: durableInboxBridge, now: T0 + 8 * 3600_000, root, readers: { [durableInboxBridge]: () => { throw new Error('归档读不到'); } } });
  assert.deepEqual([r.status, r.partial, r.digestId], ['resumed-partial', true, null]);
  assert.match(r.digestError, /归档读不到/);
  assert.ok(readJournal(controlPaths(root)).some(e => e.phase === 'resuming/digest-error'));
  assert.ok(!fs.existsSync(path.join(root, `ctl/${durableInboxBridge}`, PAUSE_FILE)), '闸门已撤');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, `ctl/${durableInboxBridge}`, RESUME_FILE), 'utf8')).digestId, null);
  assert.match(formatResumeReply(r), /digest 生成失败/);
  assert.doesNotMatch(formatResumeReply(r), /已完成/);
  const noReader = await resumeBridge({ target: replayBridge, now: T0, root, readers: {} });
  assert.equal(noReader.status, 'not-paused');
});

test('锁：另一事务持锁时拒绝；陈旧锁被回收', async () => {
  const root = fixtureRoot();
  const paths = controlPaths(root);
  fs.writeFileSync(paths.lock, JSON.stringify({ txId: 'other', pid: process.pid, at: Date.now() }));
  await assert.rejects(pauseBridge({ target: rawArchiveBridge, reason: 'x', now: T0, root }), err => err.code === 'busy');
  fs.writeFileSync(paths.lock, JSON.stringify({ txId: 'old', pid: 999999, at: Date.now() - 10 * 60_000 }));
  const r = await pauseBridge({ target: rawArchiveBridge, reason: 'x', now: T0, root });
  assert.equal(r.status, 'paused');
  assert.ok(!fs.existsSync(paths.lock), '事务结束释放锁');
});

test('半途失败可补齐：PAUSED.json 已在而真源无记录 → 再 pause 一次补写记录，不重复文件', async () => {
  const root = fixtureRoot();
  fs.mkdirSync(path.join(root, `ctl/${rawArchiveBridge}`), { recursive: true });
  fs.writeFileSync(path.join(root, `ctl/${rawArchiveBridge}`, PAUSE_FILE), JSON.stringify({ recordId: `dt-20260906-${rawArchiveBridge}`, pausedAt: '2026-09-06T21:00:00+08:00', reason: '旧' }));
  const status = bridgeStatus({ root, now: T0 });
  assert.ok(status.bridges.find(b => b.bridge === rawArchiveBridge).problems.some(p => /半途失败/.test(p)));
  const r = await pauseBridge({ target: rawArchiveBridge, reason: '补齐', now: T0, root });
  assert.equal(r.status, 'paused');
  assert.equal(loadJson(path.join(root, 'downtime.json')).records[0].id, `dt-20260906-${rawArchiveBridge}`);
});

test('status：六座全列、只标三座可控、问题提示、纯文本回复', async () => {
  const root = fixtureRoot();
  await pauseBridge({ target: rawArchiveBridge, reason: '额度', now: T0, root });
  const s = bridgeStatus({ root, now: T0 + 3600_000 });
  assert.equal(s.bridges.length, 6);
  assert.deepEqual(s.bridges.filter(b => b.commandTarget).map(b => b.bridge).sort(), [rawArchiveBridge, replayBridge, durableInboxBridge].sort());
  const rawStatus = s.bridges.find(b => b.bridge === rawArchiveBridge);
  assert.deepEqual([rawStatus.state, rawStatus.pausedHours, rawStatus.pauseFile, rawStatus.pauseMode], ['paused', 1, true, 'gate']);
  assert.ok(rawStatus.problems.some(p => /PAUSE-OBSERVED/.test(p)));
  fs.writeFileSync(path.join(root, `ctl/${rawArchiveBridge}`, OBSERVED_FILE), JSON.stringify({ recordId: `dt-20260906-${rawArchiveBridge}`, offset: 7, effectiveFromUpdateId: 6, observedAt: 'x' }));
  const s2 = bridgeStatus({ root, now: T0 + 3600_000 });
  assert.deepEqual(s2.bridges.find(b => b.bridge === rawArchiveBridge).problems, []);
  const text = formatStatusReply(s2);
  assert.match(text, new RegExp(String.raw`⏸ ${cast.digestPersona} 停机 1h（额度）`));
  assert.match(text, new RegExp(String.raw`✅ ${cast.observerDisplay} 运行中  \[不可控\]`));
  assert.doesNotMatch(text, /[*_`]/, '纯文本，不含 Markdown 标记');
});


test('digest 失败后新命令补生成同一窗口，重复 update 不重做，重试时的新消息不吞入旧包', async () => {
  const root = fixtureRoot();
  await pauseBridge({ target: rawArchiveBridge, reason: '额度', now: T0, root });
  const via = { kind: 'telegram', updateId: 9010, userId: OWNER };
  const first = await resumeBridge({ target: rawArchiveBridge, now: T0 + 8 * 3600_000, root, requestedVia: via,
    readers: { [rawArchiveBridge]: () => { throw new Error('archive unavailable'); } } });
  assert.equal(first.status, 'resumed-partial');
  const dup = await resumeBridge({ target: rawArchiveBridge, now: T0 + 12 * 3600_000, root, requestedVia: via,
    readers: { [rawArchiveBridge]: () => { throw new Error('must not invoke'); } } });
  assert.equal(dup.idempotent, true);
  assert.equal(dup.digestError, first.digestError);
  const recovered = await resumeBridge({ target: rawArchiveBridge, now: T0 + 12 * 3600_000, root,
    requestedVia: { ...via, updateId: 9011 }, readers: { [rawArchiveBridge]: () => ({
      updates: [msg(101, '-1009000000001', '2026-09-07T03:00+08:00', '旧窗口'),
        msg(102, '-1009000000001', '2026-09-07T09:00+08:00', '恢复后消息')],
      source: { kind: 'test', paths: ['memory'] },
    }) } });
  assert.equal(recovered.recoveryRetry, true);
  assert.equal(recovered.status, 'resumed');
  assert.equal(recovered.resumedAt, first.resumedAt);
  assert.equal(recovered.digestSummary.items, 1);
  const record = loadJson(path.join(root, 'downtime.json')).records[0];
  assert.equal(record.digestError, undefined);
  assert.equal(record.until, first.resumedAt);
  const items = fs.readFileSync(path.join(root, 'downtime-digests', recovered.digestId + '.items.jsonl'), 'utf8');
  assert.match(items, /旧窗口/);
  assert.doesNotMatch(items, /恢复后消息/);
});

test('status 纯只读：不 promote 旧指令；确认但仍有 hold 进度不能显示已清空', async () => {
  const root = fixtureRoot();
  const controlDir = path.join(root, `ctl/${rawArchiveBridge}`);
  fs.mkdirSync(controlDir, { recursive: true });
  const resume = { recordId: 'legacy', target: rawArchiveBridge, mode: 'digest', resumedAt: '2026-09-07T06:00+08:00',
    window: { start: '2026-09-06T22:00+08:00', end: '2026-09-07T06:00+08:00' } };
  fs.writeFileSync(path.join(controlDir, RESUME_FILE), JSON.stringify(resume));
  const before = fs.readdirSync(controlDir).sort();
  const status = () => bridgeStatus({ root }).bridges.find(item => item.bridge === rawArchiveBridge);
  assert.equal(status().resumePending, true);
  assert.deepEqual(fs.readdirSync(controlDir).sort(), before);
  const gate = new PauseGate({ controlDir, bridge: rawArchiveBridge });
  const retained = gate.consumeResume();
  gate.markRecoveryProgress(retained, { complete: false, heldUpdateIds: [7], errors: [] });
  gate.acknowledgeResume(retained);
  assert.equal(status().resumePending, true);
  assert.equal(status().recoveryPendingCount, 1);
  gate.markRecoveryProgress(retained, { complete: true, heldUpdateIds: [], errors: [] });
  assert.equal(status().resumePending, false);
});

test('重复命令逐行校验控制账，采用最后一次完成，遇到后续坏行拒绝操作', async t => {
  const root = fixtureRoot();
  const { journal } = controlPaths(root);
  const via = { kind: 'telegram', updateId: 901, userId: OWNER };
  const completed = { phase: 'paused', updateId: 901, result: { status: 'paused', recordId: 'last' } };
  const old = { ...completed, result: { status: 'paused', recordId: 'old' } };
  fs.writeFileSync(journal, [old, { phase: 'pausing', reason: '跨块'.repeat(12000) }, completed].map(v => JSON.stringify(v)).join('\n') + '\n');
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    assert.notEqual(file, journal, '不应一次读入控制账');
    return read(file, ...rest);
  });
  const pause = () => pauseBridge({ target: rawArchiveBridge, reason: '测试', requestedVia: via, now: T0, root });
  const result = await pause();
  assert.equal(result.recordId, 'last');
  fs.appendFileSync(journal, '{\n');
  await assert.rejects(pause, /第 4 行损坏/);
});

test('停机补读逐行遍历全量归档，只保留窗口内的消息，仍统计跨块原行', async t => {
  const root = fixtureRoot();
  const { runtimeName } = identity;
  const file = path.join(root, runtimeName('peerARawArchive'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const outside = msg(1, '-1009000000001', '2026-09-01T00:00+08:00', '旧稿'.repeat(1200));
  const inside = msg(2, '-1009000000001', '2026-09-06T23:00+08:00', '新消息');
  fs.writeFileSync(file, (JSON.stringify(outside) + '\n').repeat(200) + JSON.stringify(inside) + '\n');
  await pauseBridge({ target: rawArchiveBridge, reason: '测试', now: T0, root });
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (source, ...rest) => {
    assert.notEqual(source, file, '不应一次读入更新归档');
    return read(source, ...rest);
  });
  const result = await resumeBridge({ target: rawArchiveBridge, now: T0 + 7 * 3600_000, root });
  assert.ok(result.digestId, result.digestError);
  const manifest = loadJson(path.join(controlPaths(root).digests, result.digestId + '.manifest.json'));
  assert.equal(manifest.source.linesRead, 201);
  assert.equal(manifest.scannedUpdates, 201);
  assert.equal(manifest.excluded.outsideWindow, 200);
  assert.equal(manifest.digestItemCount, 1);
});

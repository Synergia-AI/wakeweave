// SPDX-License-Identifier: AGPL-3.0-only
// 跨机（coord transport）暂停/恢复时，发令端本机看不到目标桥的闸门文件和归档。
// node --test shared/downtime-control-remote.test.mjs —— 临时根目录 + 假 transport，不连 coord、不碰真实状态。
import cast from '../test-fixtures/fictional-cast.cjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pauseBridge, resumeBridge, bridgeStatus, formatResumeReply, formatStatusReply } from './downtime-control.mjs';
import { loadJson, TRUTH_SCHEMA } from './downtime-status.mjs';

const { rawArchive: rawArchiveBridge } = cast.exampleBridgeIds;

const SHARED_DIR = path.dirname(fileURLToPath(import.meta.url));
const tmpDirs = [];
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

function fixtureRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'downtime-remote-'));
  tmpDirs.push(root);
  fs.mkdirSync(path.join(root, 'shared'));
  const profiles = loadJson(path.join(SHARED_DIR, 'examples', 'bridge-profiles.json'));
  for (const [id, p] of Object.entries(profiles.bridges)) if (p.controlDir) p.controlDir = `ctl/${id}`;
  for (const p of Object.values(profiles.bridges)) fs.mkdirSync(path.join(root, p.dir), { recursive: true });
  fs.writeFileSync(path.join(root, 'shared', 'downtime-bridge-profiles.json'), JSON.stringify(profiles));
  fs.copyFileSync(path.join(SHARED_DIR, 'examples', 'catchup-scope.json'), path.join(root, 'shared', 'downtime-catchup-scope.json'));
  fs.writeFileSync(path.join(root, 'downtime.json'), JSON.stringify({ schema: TRUTH_SCHEMA, updatedAt: 'x', records: [] }));
  return root;
}

const scope = JSON.parse(fs.readFileSync(path.join(SHARED_DIR, 'examples', 'catchup-scope.json'), 'utf8'));
const HOME = Object.keys(scope.chats).find(id => scope.chats[id].category === 'home');
const msg = (id, dateIso) => ({ update: { update_id: id, message: { message_id: id, from: { id: 42, is_bot: false, first_name: 'x' },
  chat: { id: Number(HOME), type: 'supergroup', title: 't' }, date: Math.floor(Date.parse(dateIso) / 1000), text: 'hi' } }, archivedAt: dateIso });
// 发令端本机那份归档：停在窗口之前（像 09-12 冻结的镜像）
const staleReader = () => ({ updates: [msg(1, '2026-09-11T08:00+08:00')], source: { kind: 'test-stale', paths: ['mirror'] } });
const liveReader = () => ({ updates: [msg(1, '2026-09-11T08:00+08:00'), msg(2, '2026-11-17T12:00+08:00')], source: { kind: 'test-live', paths: ['live'] } });

const PAUSED_AT = Date.parse('2026-11-17T08:00:00+08:00');
const RESUMED_AT = Date.parse('2026-11-18T08:00:00+08:00'); // 24h → digest

function fakeTransport({ pauseState = async () => ({ seq: 1, queued: true, observed: true, consumed: true, observedBy: 'server' }) } = {}) {
  return {
    kind: 'coord',
    handles: target => target === rawArchiveBridge,
    pause: async () => ({ seq: 1, observed: true, observedBy: 'server', queued: true }),
    resume: async () => ({ seq: 2, observed: true, observedBy: 'server', queued: true }),
    observed: async () => null,
    pauseState,
  };
}

test('跨机恢复，发令端本机归档在窗口内一条都没有 → 报 resumed-partial，不写空补读包，不报成功', async () => {
  const root = fixtureRoot();
  const transport = fakeTransport();
  await pauseBridge({ target: rawArchiveBridge, reason: '测试', now: PAUSED_AT, root, transport });
  const r = await resumeBridge({ target: rawArchiveBridge, now: RESUMED_AT, root, transport, readers: { [rawArchiveBridge]: staleReader } });
  assert.equal(r.mode, 'digest');
  assert.equal(r.status, 'resumed-partial');
  assert.equal(r.partial, true);
  assert.equal(r.digestId, null);
  assert.match(r.digestError, /跨机/);
  assert.ok(!fs.existsSync(path.join(root, 'downtime-digests')) || fs.readdirSync(path.join(root, 'downtime-digests')).length === 0, '发令端树里不留空包');
  assert.match(formatResumeReply(r), /digest 生成失败/);
  const rec = loadJson(path.join(root, 'downtime.json')).records.find(x => x.bridge === rawArchiveBridge);
  assert.ok(rec.digestError, '真源记 digestError，留给 recoveryRetry 重试');
});

test('原有路径不变：本机恢复同一份「窗口内没有消息」的归档照旧 resumed（0 条）；跨机但本机归档在窗口内有消息照旧生成', async () => {
  const local = fixtureRoot();
  await pauseBridge({ target: rawArchiveBridge, reason: '测试', now: PAUSED_AT, root: local });
  const a = await resumeBridge({ target: rawArchiveBridge, now: RESUMED_AT, root: local, readers: { [rawArchiveBridge]: staleReader } });
  assert.deepEqual([a.status, a.digestSummary.items], ['resumed', 0]);

  const remote = fixtureRoot();
  const transport = fakeTransport();
  await pauseBridge({ target: rawArchiveBridge, reason: '测试', now: PAUSED_AT, root: remote, transport });
  const b = await resumeBridge({ target: rawArchiveBridge, now: RESUMED_AT, root: remote, transport, readers: { [rawArchiveBridge]: liveReader } });
  assert.deepEqual([b.status, b.digestSummary.items], ['resumed', 1]);
});

test('跨机暂停的桥，bridgeStatus 不再因本机没有 PAUSED.json 报「可能仍在生成」', async () => {
  const root = fixtureRoot();
  await pauseBridge({ target: rawArchiveBridge, reason: '测试', now: PAUSED_AT, root, transport: fakeTransport() });
  const now = PAUSED_AT + 3600000;

  const ok = await bridgeStatus({ root, now, transport: fakeTransport() });
  const rawStatus = ok.bridges.find(b => b.bridge === rawArchiveBridge);
  assert.equal(rawStatus.state, 'paused');
  assert.deepEqual(rawStatus.problems, [], '目标机已落地且桥已消费：没有问题');
  assert.doesNotMatch(formatStatusReply(ok), /仍在生成/);

  const pending = await bridgeStatus({ root, now, transport: fakeTransport({ pauseState: async () => ({ seq: 1, queued: true, observed: false, consumed: false }) }) });
  assert.match(pending.bridges.find(b => b.bridge === rawArchiveBridge).problems.join('；'), /尚未落地/);

  const unknown = await bridgeStatus({ root, now, transport: fakeTransport({ pauseState: async () => { throw new Error('coord down'); } }) });
  const u = unknown.bridges.find(b => b.bridge === rawArchiveBridge);
  assert.doesNotMatch(u.problems.join('；'), /仍在生成/);
  assert.match(formatStatusReply(unknown), /状态未知/);

  // 不传 transport 的旧调用：同步返回，行为一字不变
  const legacy = bridgeStatus({ root, now });
  assert.ok(!(legacy instanceof Promise));
  assert.match(legacy.bridges.find(b => b.bridge === rawArchiveBridge).problems.join('；'), /仍在生成/);
});

// SPDX-License-Identifier: AGPL-3.0-only
// 桥侧停机闸门的合同测试（node --test shared/downtime-gate.test.mjs）。只写临时目录。
import fictionalCast from '../../test/helpers/fictional-cast.cjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PauseGate, pausedDisposition, resumeDisposition, GATE_DISPOSITION, PAUSE_FILE, RESUME_FILE, OBSERVED_FILE, expandHome } from './downtime-gate.mjs';

const tmpDirs = [];
const mkTmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'downtime-gate-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const scope = {
  owner: { id: 1, label: fictionalCast.owner, marker: '★' },
  chats: {
    '-100001': { title: '家', category: 'home' },
    '-100002': { title: '客厅', category: 'lounge' },
    '-100003': { title: '外', category: 'external' },
  },
  aliases: {},
};
const upd = (chatId, type = 'supergroup', extra = {}) => ({ update_id: 1, message: { message_id: 1, date: 1_700_000_000, from: { id: 2, is_bot: false, first_name: 'x' }, chat: { id: Number(chatId), type, title: 't' }, text: 'hi', ...extra } });

test('state：无文件=未暂停；有 PAUSED=暂停；PAUSED 损坏=仍按暂停（fail-closed）', () => {
  const dir = mkTmp();
  const gate = new PauseGate({ controlDir: dir, bridge: fictionalCast.peerA.toLowerCase() });
  assert.equal(gate.isPaused(), false);
  fs.writeFileSync(path.join(dir, PAUSE_FILE), JSON.stringify({ recordId: `dt-20260906-${fictionalCast.peerA.toLowerCase()}`, pausedAt: 'x' }));
  assert.equal(gate.isPaused(), true);
  assert.equal(gate.state().pause.recordId, `dt-20260906-${fictionalCast.peerA.toLowerCase()}`);
  fs.writeFileSync(path.join(dir, PAUSE_FILE), '{broken');
  const s = gate.state();
  assert.equal(s.paused, true);
  assert.equal(s.corrupt, true);
  fs.rmSync(path.join(dir, PAUSE_FILE));
  assert.equal(gate.isPaused(), false);
});

test('markObserved：同一记录只写一次，记 offset 与 effectiveFromUpdateId', () => {
  const dir = mkTmp();
  const gate = new PauseGate({ controlDir: path.join(dir, 'nested', 'ctl'), bridge: 'peerc' });
  assert.equal(gate.markObserved({ offset: 10 }), null, '未暂停时不写');
  fs.mkdirSync(gate.controlDir, { recursive: true });
  fs.writeFileSync(gate.pauseFile, JSON.stringify({ recordId: 'dt-20260906-peerc' }));
  const first = gate.markObserved({ offset: 42, lastUpdateId: 41, now: 0 });
  assert.deepEqual([first.offset, first.effectiveFromUpdateId, first.recordId, first.bridge], [42, 41, 'dt-20260906-peerc', 'peerc']);
  assert.equal(gate.markObserved({ offset: 99 }), null, '第二次不再写');
  assert.equal(JSON.parse(fs.readFileSync(path.join(gate.controlDir, OBSERVED_FILE), 'utf8')).offset, 42);
  const fresh = new PauseGate({ controlDir: gate.controlDir, bridge: 'peerc' });
  assert.equal(fresh.markObserved({ offset: 77 }).offset, 42, '进程重启后认既有 observed，不覆盖');
});

test('consumeResume：读取不消费，分类确认后留档；损坏抛错', () => {
  const dir = mkTmp();
  const gate = new PauseGate({ controlDir: dir, bridge: fictionalCast.peerB.toLowerCase() });
  assert.equal(gate.consumeResume(), null);
  fs.writeFileSync(path.join(dir, RESUME_FILE), JSON.stringify({ mode: 'digest', recordId: 'dt-1', window: { start: 'a', end: 'b' } }));
  const r = gate.consumeResume({ now: 0 });
  assert.equal(r.mode, 'digest');
  assert.ok(fs.existsSync(path.join(dir, RESUME_FILE)));
  assert.ok(fs.existsSync(r.resumeFile));
  assert.equal(gate.consumeResume().resumeIdentity, r.resumeIdentity, '确认前可重试');
  gate.acknowledgeResume(r, { now: 0 });
  assert.equal(gate.consumeResume(), null, '确认后不再待办');
  assert.equal(gate.resumes({ includeCompleted: true }).length, 1, '原事务留档供迟到消息分类');
  fs.writeFileSync(path.join(dir, RESUME_FILE), '{');
  assert.throws(() => gate.consumeResume(), /损坏/);
});

test('pausedDisposition：内部群/访客群/私聊 hold；外群终态弃读；未分类 hold；非 message / 服务消息 ignored', () => {
  assert.deepEqual(pausedDisposition(upd('-100001'), scope), { disposition: GATE_DISPOSITION.hold, terminal: false, category: 'home', chatId: '-100001' });
  assert.equal(pausedDisposition(upd('-100002'), scope).category, 'lounge');
  assert.deepEqual(pausedDisposition(upd(5, 'private'), scope), { disposition: GATE_DISPOSITION.hold, terminal: false, category: 'private', chatId: '5' });
  assert.deepEqual(pausedDisposition(upd('-100003'), scope), { disposition: GATE_DISPOSITION.external, terminal: true, category: 'external', chatId: '-100003' });
  assert.equal(pausedDisposition(upd('-100999'), scope).category, 'unclassified');
  assert.equal(pausedDisposition({ update_id: 3, callback_query: {} }, scope).disposition, GATE_DISPOSITION.ignored);
  assert.equal(pausedDisposition(upd('-100001', 'supergroup', { text: undefined, new_chat_members: [{}] }), scope).disposition, GATE_DISPOSITION.ignored);
});

test('resumeDisposition：digest 模式下窗口内内部群/访客群 → included；私聊/窗外/replay → null', () => {
  const resume = { mode: 'digest', recordId: 'dt-1', digestId: `${fictionalCast.peerA.toLowerCase()}-x`, verifiedSourceKeys: new Set(['1:-100001:1']), window: { start: '2026-09-04T21:47+08:00', end: '2026-09-05T22:53+08:00' } };
  const inWin = Math.floor(Date.parse('2026-09-05T08:00+08:00') / 1000);
  assert.deepEqual(resumeDisposition({ category: 'home', date: inWin, sourceKey: '1:-100001:1' }, resume), { disposition: GATE_DISPOSITION.included, terminal: true, digestId: `${fictionalCast.peerA.toLowerCase()}-x`, recordId: 'dt-1' });
  assert.equal(resumeDisposition({ category: 'private', date: inWin }, resume), null);
  assert.equal(resumeDisposition({ category: 'lounge', date: Math.floor(Date.parse('2026-09-05T23:00+08:00') / 1000) }, resume), null);
  assert.equal(resumeDisposition({ category: 'home', date: inWin }, { ...resume, mode: 'replay' }), null);
  assert.equal(resumeDisposition({ category: 'home', date: inWin }, null), null);
});

test('expandHome：~/ 展开，其余原样', () => {
  assert.equal(expandHome('~/.claude/x'), path.join(os.homedir(), '.claude/x'));
  assert.equal(expandHome('GPT/x'), 'GPT/x');
});

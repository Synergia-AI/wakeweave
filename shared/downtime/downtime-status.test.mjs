// SPDX-License-Identifier: AGPL-3.0-only
// 停机公告单一真源渲染/对账的合同测试（node --test shared/downtime-status.test.mjs）。
// 只在临时目录写入，结束后核对共享目录与工作区根目录的文件列表。
import cast from '../test-fixtures/fictional-cast.cjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  validateProfiles, validateTruth, activeRecord, expectedPlannedDowntime, renderStatusPage, renderGuardFile,
  render, check, replaceHandwrittenGuard, isGeneratedGuard, guardRecordId, recordHash, loadJson,
  DowntimeError, GENERATED_MARK, PROFILES_SCHEMA, TRUTH_SCHEMA, sha256,
} from './downtime-status.mjs';

const { pausedBridge, resumedBridge } = cast;
const resumeCondition = `${cast.owner} 亲口说「开始修小芽」`;

const SHARED_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SHARED_DIR, '..');
const tmpDirs = [];
const mkTmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'downtime-status-')); tmpDirs.push(d); return d; };
let sharedBefore, rootBefore;
before(() => { sharedBefore = fs.readdirSync(SHARED_DIR).sort(); rootBefore = fs.readdirSync(ROOT_DIR).sort(); });
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
  assert.deepEqual(fs.readdirSync(SHARED_DIR).sort(), sharedBefore, '测试不得在 shared/ 留下文件');
  assert.deepEqual(fs.readdirSync(ROOT_DIR).sort(), rootBefore, '测试不得在工作区根留下文件');
});

const profiles = () => ({
  schema: PROFILES_SCHEMA,
  universalRules: [`停机全部由 ${cast.owner} 决定`],
  bridges: {
    [pausedBridge]: { displayName: cast.pausedDisplay, panelId: pausedBridge, dir: cast.pausedDir, guardFile: '⛔停机中_请勿启动.md', units: [cast.pausedUnit], layers: '三层', doNot: ['不要 bootstrap'], wakeOrder: ['enable', 'bootstrap'] },
    [resumedBridge]: { displayName: cast.resumedDisplay, panelId: `${resumedBridge}-bridge`, dir: cast.resumedDir, guardFile: '⛔停机中_请勿启动.md', units: [], wakeOrder: null },
  },
});
const pausedRecord = (bridge = pausedBridge) => ({
  id: `dt-20260901-${bridge}`, bridge, state: 'paused', since: '2026-09-01T21:30+08:00', decidedBy: cast.owner,
  decision: cast.pausedDecision, reason: cast.pausedReason, resumeCondition,
  disabledUnits: [cast.pausedUnit], stateAtStop: ['未完成 0 条'], resumedAt: null,
});
const resumedRecord = (bridge = resumedBridge) => ({
  id: `dt-20260904-${bridge}`, bridge, state: 'resumed', since: '2026-09-04T21:47+08:00', until: '2026-09-05T22:53+08:00',
  decidedBy: cast.owner, decision: '等额度', reason: 'Codex 额度耗尽', resumedAt: '2026-09-05T22:53+08:00', digestId: `${bridge}-20260904T2147-20260905T2253`,
});
const truth = (records = [pausedRecord(), resumedRecord()]) => ({ schema: TRUTH_SCHEMA, updatedAt: '2026-09-06T20:00+08:00', records });
const NOW = Date.parse('2026-09-06T20:00+08:00');

test('合成文件：downtime.json 与档案通过校验，三条记录如预期', () => {
  const p = validateProfiles(loadJson(path.join(SHARED_DIR, 'examples', 'bridge-profiles.json')));
  const { unsupported, guest, rawArchive } = cast.exampleBridgeIds;
  const root = mkTmp();
  const file = path.join(root, 'downtime.json');
  const pausedGuest = { ...pausedRecord(guest), id: `dt-20260831-${guest}`, since: '2026-09-01T04:00+08:00' };
  fs.writeFileSync(file, JSON.stringify(truth([pausedRecord(unsupported), resumedRecord(rawArchive), pausedGuest])));
  const t = validateTruth(loadJson(file), p);
  assert.equal(sha256(JSON.stringify(Object.keys(p.bridges).sort())), cast.exampleBridgeIdsHash);
  assert.equal(activeRecord(t, unsupported).id, `dt-20260901-${unsupported}`);
  assert.equal(activeRecord(t, guest).id, `dt-20260831-${guest}`);
  assert.equal(activeRecord(t, rawArchive), null);
  assert.equal(t.records.find(r => r.bridge === rawArchive).digestId, `${rawArchive}-20260904T2147-20260905T2253`);
  // 真源写的是东八区 09-01 04:00（手写 ⛔ 文件记的是 PDT 08-31 13:0x）；面板 bridges.json 写的是 PDT 日期 08-31——那是 check 该抓出来的差异
  assert.deepEqual(expectedPlannedDowntime(activeRecord(t, guest)), { since: '2026-09-01', reason: activeRecord(t, guest).reason }, 'since 按东八区日期');
});

test('校验 fail-closed：未知桥、双 paused、缺 resumeCondition、无时区、resumed 缺 until', () => {
  const p = profiles();
  assert.throws(() => validateTruth(truth([{ ...pausedRecord(), bridge: 'ghost', id: 'dt-20260901-ghost' }]), p), /不在档案里/);
  assert.throws(() => validateTruth(truth([pausedRecord(), { ...pausedRecord(), id: `dt-20260902-${pausedBridge}` }]), p), /两条 paused/);
  assert.throws(() => validateTruth(truth([{ ...pausedRecord(), resumeCondition: '' }]), p), /resumeCondition/);
  assert.throws(() => validateTruth(truth([{ ...pausedRecord(), since: '2026-09-01 21:30' }]), p), /时区/);
  assert.throws(() => validateTruth(truth([{ ...resumedRecord(), until: undefined }]), p), /until/);
  assert.throws(() => validateTruth(truth([{ ...resumedRecord(), until: '2026-09-04T20:00+08:00', resumedAt: '2026-09-04T20:00+08:00' }]), p), /不能早于/);
  const sameInstant = { ...resumedRecord(), until: resumedRecord().since, resumedAt: resumedRecord().since };
  validateTruth(truth([sameInstant]), p);   // 同一瞬间 pause+resume 合法：她要能立刻撤回自己刚下的命令
  assert.throws(() => validateTruth(truth([{ ...pausedRecord(), id: `${pausedBridge}-1` }]), p), /id 非法/);
  assert.throws(() => validateProfiles({ schema: 'x' }), /schema/);
  assert.throws(() => validateProfiles({ schema: PROFILES_SCHEMA, bridges: { a: { displayName: 'a', panelId: 'a', dir: 'a' } } }), /guardFile/);
});

test('状态页：停机行、运行行、历史表、铁律、GENERATED 标记', () => {
  const text = renderStatusPage(truth(), profiles(), { now: NOW });
  assert.match(text, new RegExp(`<!-- ${GENERATED_MARK}`));
  assert.match(text, new RegExp(String.raw`\| \*\*${cast.pausedDisplay}\*\* \| ⏸ \*\*停机中\*\*（已 4 天） \| 2026-09-01 21:30 \| ${cast.pausedReason} \| ${resumeCondition} \| \`${cast.pausedUnit}\` \| \`dt-20260901-${pausedBridge}\` \|`));
  assert.match(text, new RegExp(`\\| ${cast.resumedDisplay} \\| ✅ 运行中 \\|`, ""));
  assert.match(text, new RegExp(`\\| ${cast.resumedDisplay} \\| 2026-09-04 21:47 \\| 2026-09-05 22:53 \\| 25 小时 06 分 \\| Codex 额度耗尽 \\| \`${resumedBridge}-20260904T2147-20260905T2253\` \\| \`dt-20260904-${resumedBridge}\` \\|`, ""));
  assert.match(text, new RegExp(`- 停机全部由 ${cast.owner} 决定`, ""));
  assert.match(text, /生成时间 2026-09-06T20:00:00\+08:00/);
});

test('守卫文件：首行 GENERATED 标记含记录 id 与 hash，正文含决定原话、禁做、叫醒顺序', () => {
  const r = pausedRecord();
  const text = renderGuardFile(r, profiles().bridges[pausedBridge], { now: NOW });
  assert.ok(isGeneratedGuard(text));
  assert.deepEqual(guardRecordId(text), [r.id, recordHash(r)]);
  assert.match(text, new RegExp(String.raw`^# ⛔ ${cast.pausedDisplay} 计划内停机 · 自 2026-09-01 21:30 东八区$`, "m"));
  assert.match(text, new RegExp(String.raw`> ${cast.pausedDecision}`));
  assert.match(text, new RegExp(`\\*\\*在 ${resumeCondition} 之前，任何人不要把它拉起来。\\*\\*`, ""));
  assert.match(text, new RegExp(String.raw`- launchd \`${cast.pausedUnit}\`：\`launchctl disable\` \+ \`bootout\``));
  assert.match(text, /- 不要 bootstrap/);
  assert.match(text, /1\. enable\n2\. bootstrap/);
  const noWake = renderGuardFile({ ...r, bridge: resumedBridge, id: `dt-20260901-${resumedBridge}` }, profiles().bridges[resumedBridge], { now: NOW });
  assert.match(noWake, /尚未实操核验/);
});

test('render：写状态页与 paused 守卫文件；resumed 桥的 GENERATED 守卫被撤销；手写守卫只报告不动；幂等', () => {
  const root = mkTmp();
  const p = profiles();
  const t = truth();
  const statusPath = path.join(root, 'DOWNTIME_STATUS.md');
  // 在已经恢复的桥目录里预置一份旧的自动生成守卫。
  const resumedGuard = path.join(root, cast.resumedDir, '⛔停机中_请勿启动.md');
  fs.mkdirSync(path.dirname(resumedGuard), { recursive: true });
  fs.writeFileSync(resumedGuard, `<!-- ${GENERATED_MARK} from downtime.json record dt-20260904-${resumedBridge} hash 0000000000000000 — DO NOT EDIT -->\n旧的`);
  // 桥目录要在本机存在，render 才替它写守卫（见下一条 dir-absent 用例）
  fs.mkdirSync(path.join(root, cast.pausedDir), { recursive: true });

  const dry = render({ truth: t, profiles: p, root, statusPath, now: NOW, write: false });
  assert.ok(!fs.existsSync(statusPath), 'dry-run 不写');
  assert.ok(fs.existsSync(resumedGuard), 'dry-run 不删');
  assert.deepEqual(dry.actions.map(a => a.action), ['write', 'write', 'revoke']);

  const first = render({ truth: t, profiles: p, root, statusPath, now: NOW });
  assert.deepEqual(first.actions.map(a => a.action), ['write', 'write', 'revoke']);
  assert.ok(fs.existsSync(statusPath));
  const pausedGuard = path.join(root, cast.pausedDir, '⛔停机中_请勿启动.md');
  assert.ok(isGeneratedGuard(fs.readFileSync(pausedGuard, 'utf8')));
  assert.ok(!fs.existsSync(resumedGuard), '已恢复的桥的 GENERATED 守卫被撤销');

  const again = render({ truth: t, profiles: p, root, statusPath, now: NOW + 60_000 });
  assert.deepEqual(again.actions.map(a => a.action), ['unchanged', 'unchanged', 'none'], '只有生成时间变了不算变化');

  // 手写守卫：换成非 GENERATED 内容 → render 不动它
  fs.writeFileSync(pausedGuard, '# 手写的\n');
  const kept = render({ truth: t, profiles: p, root, statusPath, now: NOW });
  assert.equal(kept.actions.find(a => a.bridge === pausedBridge).action, 'handwritten-kept');
  assert.equal(fs.readFileSync(pausedGuard, 'utf8'), '# 手写的\n');

  // replace-handwritten：必须留底，然后变成 GENERATED
  assert.throws(() => replaceHandwrittenGuard({ truth: t, profiles: p, bridge: pausedBridge, root, now: NOW }), /留底/);
  const backupDir = path.join(root, 'evidence');
  const out = replaceHandwrittenGuard({ truth: t, profiles: p, bridge: pausedBridge, root, now: NOW, backupDir });
  assert.equal(fs.readFileSync(out.backup, 'utf8'), '# 手写的\n');
  assert.ok(isGeneratedGuard(fs.readFileSync(pausedGuard, 'utf8')));
  assert.throws(() => replaceHandwrittenGuard({ truth: t, profiles: p, bridge: pausedBridge, root, now: NOW, backupDir }), /已是 GENERATED/);
  assert.throws(() => replaceHandwrittenGuard({ truth: t, profiles: p, bridge: resumedBridge, root, now: NOW, backupDir }), /没有 paused 记录/);

  // 记录改成 resumed 后 render：守卫撤销
  const resumedTruth = truth([{ ...pausedRecord(), state: 'resumed', until: '2026-09-07T10:00+08:00', resumedAt: '2026-09-07T10:00+08:00', resumeCondition: undefined }, resumedRecord()]);
  const revoked = render({ truth: resumedTruth, profiles: p, root, statusPath, now: NOW });
  assert.equal(revoked.actions.find(a => a.bridge === pausedBridge).action, 'revoke');
  assert.ok(!fs.existsSync(pausedGuard));
});

test('render：桥目录在本机不存在 → 跳过守卫、不 mkdir，状态页照写', () => {
  const root = mkTmp();
  const statusPath = path.join(root, 'DOWNTIME_STATUS.md');
  const out = render({ truth: truth(), profiles: profiles(), root, statusPath, now: NOW });
  const pausedAction = out.actions.find(a => a.bridge === pausedBridge);
  assert.equal(pausedAction.action, 'dir-absent');
  assert.ok(!fs.existsSync(path.join(root, cast.pausedDir)), '不得凭空建出桥目录');
  assert.ok(fs.existsSync(statusPath), '状态页不受影响');
});

test('check（只读对账）：一致 / 面板缺失 / since 不一致 / reason 文案差异只记 note / 守卫 hash 过期 / 多余守卫', () => {
  const root = mkTmp();
  const p = profiles();
  const t = truth();
  fs.mkdirSync(path.join(root, cast.pausedDir), { recursive: true });
  render({ truth: t, profiles: p, root, statusPath: path.join(root, 'DOWNTIME_STATUS.md'), now: NOW });
  const panel = (pausedPanelEntry, resumedPanelEntry = null) => ({ bridges: [{ id: pausedBridge, plannedDowntime: pausedPanelEntry }, { id: `${resumedBridge}-bridge`, plannedDowntime: resumedPanelEntry }] });

  const ok = check({ truth: t, profiles: p, bridgesJson: panel({ since: '2026-09-01', reason: cast.pausedReason }), root });
  assert.ok(ok.ok, ok.mismatches.join('；'));
  assert.deepEqual(ok.notes, []);

  const textDiff = check({ truth: t, profiles: p, bridgesJson: panel({ since: '2026-09-01', reason: '面板上的另一套文案' }), root });
  assert.ok(textDiff.ok);
  assert.match(textDiff.notes[0], /reason 文案不同/);

  const missing = check({ truth: t, profiles: p, bridgesJson: panel(null), root });
  assert.ok(!missing.ok && /真源停机中，面板 plannedDowntime=无/.test(missing.mismatches[0]));

  const extra = check({ truth: t, profiles: p, bridgesJson: panel({ since: '2026-09-01', reason: 'x' }, { since: '2026-09-04', reason: 'y' }), root });
  assert.ok(extra.mismatches.some(m => new RegExp(`${resumedBridge}：真源运行中，面板 plannedDowntime=有`, "").test(m)));

  const since = check({ truth: t, profiles: p, bridgesJson: panel({ since: '2026-09-02', reason: 'x' }), root });
  assert.ok(since.mismatches.some(m => /since 不一致/.test(m)));

  const stale = truth([{ ...pausedRecord(), reason: '改了原因' }, resumedRecord()]);
  const hashOld = check({ truth: stale, profiles: p, bridgesJson: panel({ since: '2026-09-01', reason: '改了原因' }), root });
  assert.ok(hashOld.mismatches.some(m => /hash 过期/.test(m)));

  fs.mkdirSync(path.join(root, cast.resumedDir), { recursive: true });
  fs.writeFileSync(path.join(root, cast.resumedDir, '⛔停机中_请勿启动.md'), '# 多余的\n');
  const leftover = check({ truth: t, profiles: p, bridgesJson: panel({ since: '2026-09-01', reason: 'x' }), root });
  assert.ok(leftover.mismatches.some(m => /守卫文件仍在/.test(m)));

  assert.throws(() => check({ truth: t, profiles: p, bridgesJson: {}, root }), DowntimeError);
});

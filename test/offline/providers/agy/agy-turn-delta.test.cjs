// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 可用通信按栏只送变了的、群规则送过同一版换短提醒、这扇窗附过的图不再附。
// 跑法：装配测试所用的人格包后，运行 node test/offline/providers/agy/agy-turn-delta.test.cjs。
// 纯函数直接测；拼装那一段用桩执行器跑 composeTurn（不起 agy、不联网）。内容全是编的。
const assert = require('node:assert/strict');
require('../../../../apps/shared/install-agent-persona-pack.js');
const delta = require('../../../../providers/agy/executor/agy-turn-delta.js');
const { composeTurn } = require('../../../../providers/agy/executor/agy-turn-compose.js');

let failed = 0;
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); } catch (error) { failed += 1; console.log(`not ok - ${name}\n  ${error && error.stack || error}`); }
}

const comm = (over = {}) => JSON.stringify({
  kind: 'communication_runtime_context',
  targets: [{ chatRef: 'river', displayName: '河边小群', memberNames: ['阿测', '小试'], enabled: true }],
  personToChats: { 阿测: { memberChatRefs: ['river'] } },
  held: [],
  deliverySummaries: [{ effectId: 'e1', chatRef: 'river', text: '信已送达' }],
  mind: { drives: { a: 0.1 }, drivesNote: '说明不变', thoughts: [] },
  experienceSourceIds: ['1'],
  alarms: { pending: [] },
  note: '只准备稿件',
  ...over,
});

test('第一次整份送，同样的第二次不送', () => {
  const a = delta.commDelta({ text: comm(), last: {} });
  assert.equal(a.mode, 'full');
  assert.equal(a.text, comm());
  const b = delta.commDelta({ text: comm(), last: a.hashes });
  assert.equal(b.mode, 'unchanged');
  assert.equal(b.text, '');
});

test('只送变了的栏：新回执、mind 里变了的子项、变了的栏', () => {
  const a = delta.commDelta({ text: comm(), last: {} });
  const next = comm({
    deliverySummaries: [{ effectId: 'e1', chatRef: 'river', text: '信已送达' }, { effectId: 'e2', chatRef: 'river', text: '信已送达' }],
    mind: { drives: { a: 0.2 }, drivesNote: '说明不变', thoughts: [] },
    experienceSourceIds: ['2'],
  });
  const b = delta.commDelta({ text: next, last: a.hashes });
  assert.equal(b.mode, 'delta');
  const body = JSON.parse(b.text.split('\n').slice(1).join('\n'));
  assert.deepEqual(Object.keys(body).sort(), ['deliverySummaries', 'experienceSourceIds', 'mind']);
  assert.deepEqual(body.deliverySummaries, [{ effectId: 'e2', chatRef: 'river', text: '信已送达' }]);
  assert.deepEqual(body.mind, { drives: { a: 0.2 } });
  assert.ok(!b.text.includes('河边小群'), '名单没变，不该再送');
});

test('私聊那份没有 heartbeatNote：不当成变了，回到群聊也不重送', () => {
  const g = delta.commDelta({ text: comm({ heartbeatNote: '群里记账写法' }), last: {} });
  const dm = delta.commDelta({ text: comm(), last: g.hashes });
  assert.equal(dm.mode, 'unchanged');
  const g2 = delta.commDelta({ text: comm({ heartbeatNote: '群里记账写法' }), last: dm.hashes });
  assert.equal(g2.mode, 'unchanged');
});

test('到 refreshEvery 轮整份重送一次', () => {
  let last = delta.commDelta({ text: comm(), last: {}, refreshEvery: 3 }).hashes;
  last = delta.commDelta({ text: comm(), last, refreshEvery: 3 }).hashes;
  last = delta.commDelta({ text: comm(), last, refreshEvery: 3 }).hashes;
  const r = delta.commDelta({ text: comm(), last, refreshEvery: 3 });
  assert.equal(r.mode, 'full');
});

test('不是纯 JSON 的那一版整块比；变空时说一句已过时', () => {
  const plain = '（这里只是现状给你看）\n{"a":1}';
  const a = delta.commDelta({ text: plain, last: {} });
  assert.equal(a.mode, 'whole');
  assert.equal(delta.commDelta({ text: plain, last: a.hashes }).mode, 'unchanged');
  const c = delta.commDelta({ text: '', last: a.hashes });
  assert.equal(c.mode, 'cleared');
  assert.ok(c.text.includes('已过时'));
  assert.equal(delta.commDelta({ text: '', last: {} }).text, '');
});

test('群规则：第一次带版本整份，同版换短提醒，换一版整份，回到旧版仍短', () => {
  const r1 = delta.groupRulesDelta({ reminder: '内部群规则', last: {} });
  assert.equal(r1.mode, 'full');
  assert.match(r1.text, /^〔群规则·版本 [0-9a-f]{6}〕\n内部群规则$/);
  const r2 = delta.groupRulesDelta({ reminder: '内部群规则', last: r1.hashes });
  assert.equal(r2.mode, 'short');
  const version = r1.text.slice(8, 14);
  assert.ok(r2.text.includes(version) && !r2.text.includes('内部群规则'));
  const r3 = delta.groupRulesDelta({ reminder: '外群规则', last: r2.hashes });
  assert.equal(r3.mode, 'full');
  const r4 = delta.groupRulesDelta({ reminder: '内部群规则', last: r3.hashes });
  assert.equal(r4.mode, 'short');
});

test('群规则到 refreshEvery 批整份重送', () => {
  let last = delta.groupRulesDelta({ reminder: 'R', last: {}, refreshEvery: 2 }).hashes;
  last = delta.groupRulesDelta({ reminder: 'R', last, refreshEvery: 2 }).hashes;
  assert.equal(delta.groupRulesDelta({ reminder: 'R', last, refreshEvery: 2 }).mode, 'full');
});

const img = (s) => ({ type: 'image', data: Buffer.from(s).toString('base64'), mimeType: 'image/png' });

test('图：附过的不再附，说明里写清第几张', () => {
  const a = delta.dedupeImages({ blocks: [img('猫')], last: {} });
  assert.equal(a.blocks.length, 1);
  assert.equal(a.note, '');
  const b = delta.dedupeImages({ blocks: [img('蛇'), img('猫')], last: a.hashes });
  assert.deepEqual(b.skipped, [2]);
  assert.equal(b.blocks.length, 1);
  assert.equal(b.blocks[0].data, img('蛇').data);
  assert.ok(b.note.includes('第 2 张') && b.note.includes('实际附上的是第 1 张'));
  const c = delta.dedupeImages({ blocks: [img('猫')], last: b.hashes });
  assert.equal(c.blocks.length, 0);
  assert.ok(c.note.includes('一张都没再附'));
});

test('合并散列：动态块照旧，没更新的族带过来，更新的族整族换', () => {
  const merged = delta.mergeDeltaHashes(
    { 手表: 'h1', '§comm.f.x': 'stale' },
    { '§img.aa': '1', '§comm.f.y': 'old' },
    { [delta.COMM]: { '§comm.f.z': 'new' } },
  );
  assert.deepEqual(merged, { 手表: 'h1', '§img.aa': '1', '§comm.f.z': 'new' });
});

// ── composeTurn：桩执行器 ──
function stubEx({ enabled, hashes = {} }) {
  return {
    state: { lastDynamicHashes: hashes, abandonedDraft: null },
    config: { maxPromptBytes: 150000, turnDelta: { enabled, refreshEvery: 30 } },
    rewindConfig: { enabled: false },
    _dynamicBlocks: () => ({ 现在: '【现在】2026-01-01 周四 10:00（东八区）。', 手表: '', 可用通信: comm({ heartbeatNote: '群里记账写法' }), 'Hub 召回': '' }),
    log: () => {},
  };
}
const RULES = '〔桥：这一轮是 Telegram 群聊的一批消息〕\n【群规则】'.padEnd(2000, '规');
function turn(images) {
  return {
    input: { context: { trustZone: 'family_group' }, compiledMemory: null },
    plan: { catchUp: { text: '', roundCount: 0, newCursor: null } },
    hb: null,
    grp: true,
    userTextEarly: 'TG_GROUP_BATCH_V2 阿测：你好',
    reminderEarly: `${RULES}\n\n工具可选值`,
    reminderBase: RULES,
    toolValueNote: '工具可选值',
    imageBlocks: images,
    userLabel: '⟦群聊⟧',
  };
}

test('群聊批：第一批整份，提交后第二批只剩短提醒和群消息，图不再附', () => {
  const ex = stubEx({ enabled: true });
  const first = composeTurn(ex, turn([img('猫')]));
  assert.ok(first.promptText.includes('河边小群'));
  assert.ok(first.promptText.includes('【群规则】'));
  assert.equal(first.imageBlocks.length, 1);
  ex.state.lastDynamicHashes = first.dynamic.hashes; // 这一轮被采用、提交
  const second = composeTurn(ex, turn([img('猫')]));
  assert.ok(!second.promptText.includes('河边小群'), '名单不该再送');
  assert.ok(!second.promptText.includes('【群规则】'), '群规则不该再送');
  assert.ok(second.promptText.includes('一字不差'));
  assert.ok(second.promptText.includes('工具可选值'));
  assert.ok(second.promptText.endsWith('TG_GROUP_BATCH_V2 阿测：你好'));
  assert.equal(second.imageBlocks.length, 0);
  assert.ok(second.promptText.length < first.promptText.length / 3, `${second.promptText.length} vs ${first.promptText.length}`);
  assert.deepEqual(second.deltaLog, { comm: 'unchanged', rules: 'short', images: '0/1' });
});

test('开关关着：可用通信、群规则、图照旧每批都送', () => {
  const ex = stubEx({ enabled: false });
  const first = composeTurn(ex, turn([img('猫')]));
  ex.state.lastDynamicHashes = first.dynamic.hashes;
  const second = composeTurn(ex, turn([img('猫')]));
  assert.ok(second.promptText.includes('河边小群'));
  assert.ok(second.promptText.includes('【群规则】'));
  assert.equal(second.imageBlocks.length, 1);
  assert.equal(second.deltaLog, null);
});

module.exports = { stubEx, turn, img };
if (require.main !== module) return;
if (failed) { console.log(`${failed} failed`); process.exit(1); }
console.log('all passed');

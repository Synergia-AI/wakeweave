#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// 验证 eggshell-memory（AGPL-3.0-only）的移植契约。上游署名为蛋壳与墨安。
// 原版权和移植来源见 memory/recall/recall-event.js。

// 事件召回的证据窗口、日期出处、选择约束与工具接线。
//
// 锁六条：
//   ① evidenceWindows：短句合并 ≤400、超长单元 400/350 重叠滑窗、原文无损
//   ② rankWindows：词法重叠只排序不准入（零命中窗口仍在结果里）
//   ③ datesOfEvent/dateOptions：日期锁发生证据集合；竞争事件缺日期 → 整体空
//   ④ resolveSelection 默认拒绝门：坏键集/陌生 id/窗口越界/windows>2 全抛
//   ⑤ 移植合同：SPDX AGPL 头 + 蛋壳/墨安署名在场
//   ⑥ 接线：recall_event 注册、内部群白名单含它

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { newSyntheticMemoryClient, captureOfferedTools } = require('../../helpers/openrouter-memory-turn.cjs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..', '..', '..');
const {
  dateOptions,
  datesOfEvent,
  evidenceWindows,
  rankWindows,
  resolveSelection,
} = require('../../../../memory/recall/recall-event.js');

let passed = 0;
const pass = (label) => { passed += 1; console.log(`PASS  ${label}`); };

// ① 窗口化
{
  const short = evidenceWindows('第一句。第二句！第三句？');
  assert.equal(short.length, 1, '短句合并成一窗');
  assert.equal(short[0].text, '第一句。第二句！第三句？', '窗口保留原文');

  const longUnit = '长'.repeat(1000); // 无标点超长单元 → 滑窗
  const slid = evidenceWindows(longUnit);
  assert.ok(slid.length >= 3, `1000 字单元应切出 ≥3 窗（实际 ${slid.length}）`);
  assert.equal(slid[0].text.length, 400);
  assert.equal(slid[1].text.slice(0, 50), longUnit.slice(350, 400), '350 步长重叠');
  const mixed = evidenceWindows(`${'甲'.repeat(300)}。${'乙'.repeat(300)}。`);
  assert.equal(mixed.length, 2, '两个 300 字句不该挤进一窗（超 400 就分）');
  pass('① evidenceWindows：合并/滑窗/重叠/原文无损');
}

// ② 排序不准入
{
  const windows = evidenceWindows('这里讲裤影忍者的立项。这里讲完全无关的天气。');
  const ranked = rankWindows(windows, '裤影忍者');
  assert.equal(ranked.length, windows.length, '零命中的窗口不得被丢（排序≠准入）');
  assert.match(ranked[0].text, /裤影忍者/, '命中窗排前面');
  pass('② rankWindows：词法重叠只排序，绝不准入');
}

// ③ 日期出处
{
  const event = {
    eventId: 'EVT-20260917-01-裤影忍者立项',
    dayKeys: ['2026-09-17'],
    span: { startAt: '2026-09-17T03:00:00.000Z', endAt: '2026-09-17T05:00:00.000Z' },
    content: '经过：从 2026-09-16 的草稿聊起，2026年9月17日 定案。',
  };
  const dates = datesOfEvent(event);
  assert.deepEqual(dates, ['2026-09-17'], `日期集合只含实际发生日（${dates}）`);
  const undated = { eventId: 'EVT-x', dayKeys: [], span: {}, content: '没有任何日期。' };
  assert.deepEqual(dateOptions([event, undated]), [], '竞争事件缺日期 → 整体返回空');
  assert.equal(dateOptions([event]).length, 1, '单事件不受竞争门约束');
  pass('③ 日期锁真实出现集合；undated competing event → 空');
}

// ④ 默认拒绝门
{
  const gate = { validIds: new Set(['EVT-A']), windowCountFor: () => 3 };
  assert.throws(() => resolveSelection({ select: 'EVT-A', extra: 1 }, gate), /selector_invalid_keys/);
  assert.throws(() => resolveSelection({ select: 'EVT-B' }, gate), /selector_invalid_id/);
  assert.throws(() => resolveSelection({ select: 'EVT-A', windows: [0, 1, 2] }, gate), /selector_invalid_windows/);
  assert.throws(() => resolveSelection({ select: 'EVT-A', windows: [3] }, gate), /selector_invalid_window_range/);
  assert.throws(() => resolveSelection({ select: 'EVT-A', windows: [1.5] }, gate), /selector_invalid_window_range/);
  const ok = resolveSelection({ select: 'EVT-A', windows: [0, 2] }, gate);
  assert.deepEqual(ok, { select: 'EVT-A', windows: [0, 2] });
  pass('④ resolveSelection：五种非法形状全拒，合法通过');
}

// ⑤ 移植合同
{
  const source = fs.readFileSync(path.join(ROOT, 'memory/recall/recall-event.js'), 'utf8');
  assert.match(source, /SPDX-License-Identifier: AGPL-3\.0-only/, 'SPDX 头必须在');
  assert.match(source, /蛋壳 & 墨安/, '署名必须在');
  assert.match(source, /eggshell-memory/, '来源必须在');
  pass('⑤ AGPL SPDX 头 + 蛋壳/墨安署名 + 来源可溯');
}

// ③b 日期时区（ 真数据自查修：UTC 切片让东八区凌晨事件多出前一天）
{
  const nightEvent = {
    eventId: 'EVT-20260918-01-凌晨的事',
    dayKeys: ['2026-09-18'],
    // Z = 东八区次日 05:14；按 UTC 切片会错误地产出
    span: { startAt: '2026-09-17T21:14:00.000Z', endAt: '2026-09-17T22:07:00.000Z' },
    content: '正文里没有任何字面日期。',
  };
  const dates = datesOfEvent(nightEvent);
  assert.deepEqual(dates, ['2026-09-18'], `东八区凌晨事件不得多出前一天（实得 ${dates}）`);
  // 有 dayKeys 时它是发生日真源，不随展示时区重算；旧卡缺 dayKeys 才由 span 推算。
  assert.deepEqual(
    datesOfEvent(nightEvent, { timezoneOffsetMinutes: 0 }),
    ['2026-09-18'],
    '明确 dayKeys 不得被 UTC span 覆盖',
  );
  assert.deepEqual(datesOfEvent({ ...nightEvent, dayKeys: [] }, { timezoneOffsetMinutes: 0 }), ['2026-09-17']);
  pass('③b 日期按 owner 时区换算：东八区凌晨事件不再产生前一天的幻影');
}

// ⑧⑨⑩ 工具级反例：必须在 **async main** 里顺序执行，
//      此前用顶层 `return tool.execute(...)` 导致后面的 ⑦ 成了死代码而计数照样凑齐。
async function toolLevelCases() {
  const { buildRecallEventTool } = require('../../../../apps/engine/composition/openrouter-client.js');
  const mkEvent = (id, title, summary, day = '2026-09-17') => ({
    eventId: id,
    title,
    dayKeys: [day],
    span: { startAt: `${day}T03:00:00.000Z`, endAt: `${day}T05:00:00.000Z` },
    summary,
    content: `经过：${summary}`,
  });

  // ⑧ 字面零重叠、语义同一件事的卡必须可见（候选少，直接全给）
  {
    const events = [
      mkEvent('EVT-20260917-01-裤爆天星', '裤爆天星忍术定名', '群里给裤子开拉链的梗演成火影联动。'),
      mkEvent('EVT-20260917-02-高原织造局', '哈库拉玛塔塔高原织造局立项', '同一条接龙派生出的工厂设定。'),
    ];
    const out = await buildRecallEventTool(() => events).execute({ query: '棉裤' });
    const text = String(out.result || '');
    assert.ok(!out.error, `不该报错：${out.error}`);
    assert.match(text, /EVT-20260917-02-高原织造局/, '字面零重叠的卡必须仍可见（词法不决定准入）');
    pass('⑧ 字面零重叠、语义同一件事的卡仍在候选');
  }

  // ⑨ 日期门必须基于**可证发生日**：无日期卡不得混进任何日期范围
  {
    const undated = {
      eventId: 'EVT-UNDATED', title: '无日期事件', dayKeys: [], span: {},
      summary: '没有任何日期证据。', content: '正文也没有日期。',
    };
    const out = await buildRecallEventTool(() => [undated]).execute({ query: '任意', dateFrom: '2026-09-18' });
    const text = String(out.result || '');
    assert.ok(!/EVT-UNDATED/.test(text), '无可证日期的卡绝不能穿过日期门');
    assert.match(text, /没有可证属于它的事件卡/, '应如实说明「没有可证日期的卡不算进日期范围」');
    pass('⑨ 日期门基于可证日期：无日期卡被拒');
  }

  // ⑨a 正文回忆旧日与两个发生日之间的空档，都不能穿过日期门。
  {
    const event = {
      eventId: 'EVT-20260918-01-回顾', title: '跨日回顾',
      dayKeys: ['2026-09-18', '2026-09-22'],
      span: { startAt: '2026-09-17T20:00:00.000Z', endAt: '2026-09-22T20:00:00.000Z' },
      summary: '两次谈话', content: '回忆 2026-03-12 的旧事。',
    };
    assert.deepEqual(datesOfEvent(event), ['2026-09-18', '2026-09-22']);
    const tool = buildRecallEventTool(() => [event]);
    for (const [dateFrom, dateTo] of [['2026-03-12', '2026-03-12'], ['2026-09-20', '2026-09-20']]) {
      const out = await tool.execute({ query: '回顾', dateFrom, dateTo });
      assert.doesNotMatch(String(out.result), /【EVT-20260918-01-回顾】/);
    }
    const present = await tool.execute({ query: '回顾', dateFrom: '2026-09-22', dateTo: '2026-09-22' });
    assert.match(String(present.result), /【EVT-20260918-01-回顾】/);
    pass('⑨a 背景日期与跨日空档不冒充发生日');
  }

  // ⑩ 大库跨批 + 零词法重叠 + 相关卡在**最后一批**：语义判读必须把它捞出来
  //    （121 张 → 60+60+1 三批，验证跨批行为）
  {
    const events = [];
    for (let i = 1; i <= 120; i += 1) {
      events.push(mkEvent(`EVT-NOISE-${String(i).padStart(3, '0')}`, `无关事件${i}`, `与查询毫无关系的第 ${i} 件事。`));
    }
    // 目标卡零词法重叠且时间最早 → 排序垫底 → 落在第三批
    events.push(mkEvent('EVT-TARGET-高原织造局', '哈库拉玛塔塔高原织造局立项', '接龙派生的工厂设定。', '2026-08-01'));
    const batchSizes = [];
    let targetBatchIndex = -1;
    const generate = async (messages) => {
      const listing = String(messages[1]?.content || '');
      const ids = [...listing.matchAll(/^(EVT-[^｜\n]+)｜/gm)].map((m) => m[1]);
      batchSizes.push(ids.length);
      if (ids.some((id) => id.includes('TARGET'))) targetBatchIndex = batchSizes.length - 1;
      return JSON.stringify(ids.filter((id) => id.includes('TARGET')));
    };
    const out = await buildRecallEventTool(() => events, generate).execute({ query: '棉裤' });
    const text = String(out.result || '');
    assert.deepEqual(batchSizes, [60, 60, 1], `121 张应拆成 60+60+1（实得 ${batchSizes}）`);
    assert.equal(targetBatchIndex, 2, '目标卡应落在最后一批（排序垫底）');
    assert.match(text, /EVT-TARGET-高原织造局/, '最后一批里的零词法重叠目标卡必须被召回');
    assert.ok(!/EVT-NOISE-001/.test(text), '判读未选中的噪声卡不应展开');
    pass('⑩ 跨批大库：121 张拆 60+60+1，末批零词法重叠目标卡被召回');
  }

  // ⑩d 默认拒绝门按**本批**建：模型返回它没见过的其他批编号，必须被拒
  //     （旧实现 foreign_batch_id_accepted=true）
  {
    const events = [];
    for (let i = 1; i <= 120; i += 1) {
      events.push(mkEvent(`EVT-BATCH-${String(i).padStart(3, '0')}`, `事件${i}`, `第 ${i} 件事。`));
    }
    events.push(mkEvent('EVT-LAST-末批卡', '末批才出现的卡', '它只在第三批被展示。', '2026-08-01'));
    let call = 0;
    const generate = async (messages) => {
      call += 1;
      const listing = String(messages[1]?.content || '');
      if (call === 1) {
        assert.ok(!listing.includes('EVT-LAST-末批卡'), '第一批不该展示末批卡（前提校验）');
        return JSON.stringify(['EVT-LAST-末批卡']); // 越界：返回本批没见过的编号
      }
      return '[]';
    };
    const out = await buildRecallEventTool(() => events, generate).execute({ query: '任意' });
    const text = String(out.result || '');
    assert.ok(
      !/EVT-LAST-末批卡/.test(text),
      '第一批返回的陌生（跨批）编号必须被默认拒绝门丢弃，不得因它是全库合法 ID 就放行',
    );
    pass('⑩d 默认拒绝门按批建：跨批陌生编号被拒');
  }

  // ⑩c 降级必须**可见**：判读抛错时结果里要明说，不能静默退回字面前几张
  //     （ 实测教训：cardTextFromResponse 未定义导致每批判读都抛异常，
  //      降级路径把这个 bug 完全藏住，输出看起来一切正常）
  {
    const events = [];
    for (let i = 1; i <= 30; i += 1) events.push(mkEvent(`EVT-D-${i}`, `事件${i}`, `第 ${i} 件事。`));
    const out = await buildRecallEventTool(() => events, async () => { throw new Error('判读链炸了'); })
      .execute({ query: '任意' });
    const text = String(out.result || '');
    assert.match(text, /语义判读失败/, '判读失败必须在结果里明说');
    assert.match(text, /判读链炸了/, '必须带上真实错误原因，不能吞掉');
    pass('⑩c 判读失败可见：错误原因进结果，降级不藏 bug');
  }

  // ⑩b 判读通道不可用时如实降级，不假装这就是全部
  {
    const events = [];
    for (let i = 1; i <= 20; i += 1) events.push(mkEvent(`EVT-X-${i}`, `事件${i}`, `第 ${i} 件事。`));
    const out = await buildRecallEventTool(() => events).execute({ query: '任意' });
    assert.match(String(out.result || ''), /语义判读通道不可用/, '无判读通道必须如实说明被按字面截断');
    pass('⑩b 判读通道缺失：如实告知截断，不冒充全量');
  }
}

async function wiringAndManual() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-recall-wiring-'));
  const client = newSyntheticMemoryClient(tmp, {
    characterRoster: 'SYNTHETIC ROSTER', memoryCardDir: path.join(tmp, 'cards'),
    memoryFoldLogDir: path.join(tmp, 'folds'), memoryCardAutoGenerate: false,
  });
  try {
    const events = Array.from({ length: 18 }, (_, index) => ({
      eventId: `EVT-FIXTURE-${index}`, title: `Synthetic card ${index}`, dayKeys: ['2026-09-17'],
      summary: `Brief ${index}`, content: `Card evidence ${index}`,
    }));
    let reads = 0;
    client.memoryCards.eventCards.effectiveEvents = () => { reads += 1; return events; };
    const calls = [];
    client._callFoldApi = async (messages, options) => {
      calls.push({ messages, options });
      return { choices: [{ message: { content: '["EVT-FIXTURE-17"]' } }] };
    };
    const family = await captureOfferedTools(client, 'family_group');
    const external = await captureOfferedTools(client, 'external_group');
    const tool = family.activeTools.find(tool => tool.definition.function.name === 'recall_event');
    assert.ok(tool);
    assert.ok(!external.activeTools.some(tool => tool.definition.function.name === 'recall_event'));
    const list = await tool.execute({ query: 'synthetic evidence' });
    assert.match(list.result, /EVT-FIXTURE-17/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.usagePurpose, 'recall-select');
    const selected = await tool.execute({ select: 'EVT-FIXTURE-17' });
    assert.match(selected.result, /Card evidence 17/);
    assert.equal(reads, 2);
    pass('⑥ 实际接线：事件库 → 内部群工具 → 折叠语义选择 → 原文调用；外群未暴露');

    assert.doesNotMatch(family.messages[0].content, /【你的记忆系统·怎么用】/u);
    client._readMemoryContextSnapshot = () => ({ text: 'SYNTHETIC CARD SNAPSHOT' });
    const withSnapshot = await captureOfferedTools(client, 'family_group');
    const system = withSnapshot.messages[0].content;
    for (const quoted of ['【你的记忆系统·怎么用】', '这些卡是**摘要层**，不是完整记录',
      '就是事件卡编号', 'select=<编号>', 'query=<关键词>', '先查再答', '「仍未解决」是活的',
      'SYNTHETIC CARD SNAPSHOT']) assert.ok(system.includes(quoted), quoted);
    pass('⑦ 实际模型输入：仅在有卡时附说明书，摘要层、编号入口、两种取法、何时伸手和未决项在场');
  } finally { client.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
}

toolLevelCases()
  .then(wiringAndManual)
  .then(() => { console.log(`\n${passed} 项通过`); })
  .catch((error) => { console.error(error); process.exit(1); });

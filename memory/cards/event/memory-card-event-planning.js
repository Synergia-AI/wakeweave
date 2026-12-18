// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const { createHash } = require("node:crypto");
const { addDays } = require("../../../core/history/memory-time.js");
const { unique, isoInstantMs, cardTextFromResponse } = require('../period/memory-card-contracts.js');
const { waitForRead } = require('../../../core/transport/worker-stop.js');

const managerPorts = new WeakMap();

function dependencies(manager) {
  if (managerPorts.has(manager)) return managerPorts.get(manager);
  const ports = {
    _searchEventHistory: (...args) => manager._searchEventHistory(...args),
    sources: (...args) => manager.sources(...args),
    get eventCards() { return manager.eventCards; },
    invokeGenerateCard: (...args) => manager.generateCard(...args),
    get searchEventHistory() { return manager.searchEventHistory; },
    invokeSearchEventHistory: (...args) => manager.searchEventHistory(...args),
    invokeLog: (...args) => manager.log(...args),
  };
  managerPorts.set(manager, ports);
  return ports;
}

// ── 事件卡管道─────────────────────────────────
// 拆事件：折叠摘要只负责发现事件、圈时间范围。输出合同=JSON 数组，本地默认拒绝。
async function generateEventPlan(ports, dayKey, daySources, { signal, onWork } = {}) {
  onWork?.('历史候选读取');
  const inputIds = new Set(daySources.map((source) => source.id));
  const material = daySources
    .map((source) => `【source=${source.id}｜${source.startAt} → ${source.endAt}】\n${source.text}`)
    .join('\n\n');
  const history = await ports._searchEventHistory({ phase: 'plan', query: material.slice(0, 4_000), dayKey, signal });
  const historicalRanges = new Set(history.spans.map((span) => `${span.startAt}|${span.endAt}`));
  const historicalHints = historicalRanges.size
    ? ports.sources().filter((source) => source.dayKey !== dayKey
      && historicalRanges.has(`${source.startAt}|${source.endAt}`)).slice(0, 8)
    : [];
  const predecessorIds = new Set([
    ...history.eventIds,
    ...ports.eventCards.openEvents().map((event) => event.eventId),
  ]);
  const predecessors = ports.eventCards.effectiveEvents()
    .filter((event) => predecessorIds.has(event.eventId));
  // 仅靠关键词找前身会漏掉已结案但语义连续的事件。附上前三天的事件标题和摘要开头，帮助跨日接续。
  const recentDays = new Set([1, 2, 3].map((n) => addDays(dayKey, -n)));
  const recentEvents = ports.eventCards.effectiveEvents()
    .filter((event) => !predecessorIds.has(event.eventId)
      && (event.dayKeys || []).some((key) => recentDays.has(key)))
    .slice(-40);
  const messages = [
    {
      role: 'system',
      content: '你是事件拆分器。输入是某一天的对话摘要段，你找出这一天里**完整的事件**。\n'
        + '【卡是写给未来的召回用的】一个好事件 = 未来会被一起想起来的一团东西：'
        + '下个月有人问起「那件事是怎么回事」，回答它所需的最小完整上下文就是一张卡。'
        + '所以标题要写成**将来会被问起的那个东西**（具体的人事物，不是「若干讨论」这种筐）。\n'
        + '【一件事 = 一次完整的状态变迁闭环】同一个明确的起因引发，经历交互与演进，'
        + '收束到某个结果、定性或情绪落点；这一整条因果链走完就是一件事，'
        + '它能被讲成一个连贯的故事说给不在场的人听。\n'
        + '中间哪怕插播闲聊、换了几个群、切回私聊，只要因果链没断，仍是同一件事；'
        + '反过来，时间挨得再近、甚至在同一个群里，只要抽掉它不影响另一条链独立成立，'
        + '那就是并发的另一件事，必须拆开。同一小时可以并排有三件事，跨几小时也可以只有一件。\n'
        + '只输出 JSON 数组（0-10 项），每项键集恰好为：'
        + '{"title":"事件短标题","sourceIds":["涉及的 source id"],"startAt":"ISO 起","endAt":"ISO 止",'
        + '"continues":null}。日常寒暄、无起承转合的散聊不算事件。'
        + '这一天的事如果是「可能的前身」或「前三天事件目录」里某件事的跨天延续'
        + '（同一条因果链今天接着发生、推进或收尾），continues 填那件事的 EVT- id；'
        + '新开的事填 null。只是话题相似、没有因果接续的，不算延续。'
        + 'sourceIds 只能取自输入材料中的 source id。'
        + 'startAt/endAt 写**这件事本身**的起止时刻（可从摘要叙述里的时间取，须落在所选段落'
        + '标注的时间范围内）——不要照抄整段的边界：一段摘要里常混着并行的几件事，'
        + '把别的事的时段划进来会让后续取证把无关的原文拉进这张卡。'
        + '会话或日期变化不等于事件变化；只有因果链断开才拆成另一件事。'
        + '不加解释，不用 markdown 围栏。',
    },
    { role: 'user', content: `日期：${dayKey}\n可能的前身（仅为候选，按因果判定）：\n${predecessors
      .map((event) => `【${event.eventId}】${event.title}｜${event.summary}`)
      .join('\n') || '无'}\n前三天事件目录（按时间先后）：\n${recentEvents
      .map((event) => `【${event.eventId}】${String(event.summary || '').slice(0, 100)}`)
      .join('\n') || '无'}\n历史折叠候选（仅供判断跨天边界；不是今日 sourceId，不能当原话）：\n${historicalHints
      .map((source) => `【${source.startAt} → ${source.endAt}】${source.text.slice(0, 900)}`)
      .join('\n') || '无'}\n\n${material}` },
  ];
  onWork?.('事件计划模型请求');
  const response = await waitForRead(ports.invokeGenerateCard(messages, { cardType: 'event-plan', dayKey }, { signal }), signal);
  signal?.throwIfAborted();
  const text = cardTextFromResponse(response).replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let plan;
  try { plan = JSON.parse(text); } catch (_) { throw new Error('事件拆分返回非 JSON'); }
  if (!Array.isArray(plan)) throw new Error('事件拆分返回非数组');
  if (plan.length > 10) throw new Error(`事件拆分超上限：${plan.length}`);
  const continuationIds = new Set([
    ...ports.eventCards.openEvents().map((e) => e.eventId),
    ...predecessors.map((e) => e.eventId),
    ...recentEvents.map((e) => e.eventId),
  ]);
  const accepted = [];
  for (const item of plan) {
    const keys = Object.keys(item || {}).sort().join(',');
    if (keys !== 'continues,endAt,sourceIds,startAt,title') continue; // 默认拒绝：键集不符丢弃
    if (!String(item.title || '').trim()) continue;
    const ids = (item.sourceIds || []).map(String).filter((id) => inputIds.has(id));
    if (!ids.length) continue;
    if (item.continues !== null && !continuationIds.has(String(item.continues))) item.continues = null;
    // span 只许落在所选段落的联合时间范围内——越界就夹回边界（确定性收敛，不猜）
    const picked = daySources.filter((source) => ids.includes(source.id));
    const rangeStart = picked.map((s) => String(s.startAt)).sort()[0];
    const rangeEnd = picked.map((s) => String(s.endAt)).sort().at(-1);
    const startAt = String(item.startAt || '');
    const endAt = String(item.endAt || '');
    // 带时区偏移（+08:00）或不带毫秒的时刻按字符串比会错位或越界。
    // 四个值都是带时区的 ISO 时刻时按时间值比，收下的值统一成 toISOString()；
    // 有任何一个解析不了，照旧按字符串比。
    const ms = [startAt, endAt, rangeStart, rangeEnd].map(isoInstantMs);
    if (ms.every(Number.isFinite)) {
      const [startMs, endMs, lowMs, highMs] = ms;
      accepted.push({
        ...item,
        sourceIds: ids,
        startAt: startMs >= lowMs && startMs <= highMs ? new Date(startMs).toISOString() : rangeStart,
        endAt: endMs >= lowMs && endMs <= highMs ? new Date(endMs).toISOString() : rangeEnd,
      });
      continue;
    }
    accepted.push({
      ...item,
      sourceIds: ids,
      startAt: startAt >= rangeStart && startAt <= rangeEnd ? startAt : rangeStart,
      endAt: endAt >= rangeStart && endAt <= rangeEnd ? endAt : rangeEnd,
    });
  }
  return accepted;
}

async function searchEventHistory(ports, { phase, query, dayKey, signal }) {
  signal?.throwIfAborted();
  if (!ports.searchEventHistory) return { eventIds: [], spans: [] };
  try {
    const result = await waitForRead(ports.invokeSearchEventHistory({ phase, query, dayKey }), signal);
    return {
      eventIds: Array.isArray(result?.eventIds) ? unique(result.eventIds) : [],
      // Only canonical UTC ranges from Baoer's fold-log metadata are accepted.
      // The search excerpt itself never becomes a quote or a time inference.
      spans: Array.isArray(result?.spans) ? result.spans.filter((span) =>
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(span?.startAt)
        && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(span?.endAt)
        && Number.isFinite(Date.parse(span.startAt))
        && Number.isFinite(Date.parse(span.endAt))
        && span.startAt <= span.endAt) : [],
    };
  } catch (error) {
    signal?.throwIfAborted();
    ports.invokeLog(`[memory] 事件历史搜索失败，退回当日候选：${diagnosticError(error)}`);
    return { eventIds: [], spans: [] };
  }
}

// 选材时把时间窗只用作候选范围。
//
// 教训：事件的边界是**事件本身**，不是时间窗，也不是聊天窗口。
//   · 按时间窗批发 → 同时段并行的另几件事整窗混进卡；
//   · 按 chat 过滤 → 错的轴：同一件事在群里讲一半私聊里接着讲仍是同一件事，
//     而同一个群里同一小时照样并排跑着三件不相干的事。
// 所以：时间窗只圈**候选池**，哪些轮次真属于这件事由语义判断决定；本地按
// 编号取回原文，没被选中的一个字都不进写卡材料（eggshell「模型只选编号、
// 取材由确定性函数做」＋ anchor-memory「2–5 turns around the pivot，just the
// exchanges that bend meaning」）。
async function selectEventTurns(ports, event, turns, related, dayKey = '', { signal, onCheckpoint, onWork } = {}) {
  const BATCH = 120;
  const PREVIEW_CHARS = 60;
  const flatten = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const digest = related
    .map((r) => r.text)
    .join('\n')
    .slice(0, 4_000);
  const selected = new Set();
  for (let offset = 0; offset < turns.length; offset += BATCH) {
    const batch = turns.slice(offset, offset + BATCH);
    // Store only offsets and a full-evidence digest, never a transcript copy.
    // Changed original text, event identity or selection prompt invalidates it.
    const key = createHash('sha256').update(JSON.stringify({
      selector: 'event-select-v1', dayKey, event, digest, offset, batch,
    })).digest('hex');
    const lower = offset;
    const upper = offset + batch.length - 1;
    const cached = ports.eventCards?.eventSelection(key, lower, upper);
    if (cached !== null && cached !== undefined) {
      for (const index of cached) selected.add(index);
      onCheckpoint?.(`选材已完成至轮次 ${upper}`);
      continue;
    }
    const listing = batch
      .map((turn, index) => `[${offset + index}] ${turn.at}｜${flatten(turn.user).slice(0, PREVIEW_CHARS)}`
        + ` → ${flatten(turn.assistant).slice(0, PREVIEW_CHARS)}`)
      .join('\n');
    const messages = [
      {
        role: 'system',
        // 按因果是否闭合、主体是否聚焦、能否解耦及变化链能否单独叙述划定事件边界。
        content: '你在为一张事件卡挑选材料。下面给你一批对话轮次（编号＋摘录），'
          + '选出**真正构成这件事**的轮次编号。\n'
          + `【首要判据·召回测试】这张卡是写给未来的搜索与召回用的。请设想下个月有人问起`
          + `「${event.title}，那是怎么回事？」——**回答这个问题所需要的最小完整上下文，`
          + '就是这件事的边界**。多选一条是噪点（人家没问这个），少选一条是断章'
          + '（人家会听不懂）。时间、地点、聊天窗口都只是书架，问题才是书。\n'
          + '【什么是一件事】一次完整的状态变迁闭环：由同一个明确的起因引发，'
          + '经历交互与演进，最后达成某种结果、定性或情绪收束。这一整条因果链走完，'
          + '就是一件事——它能被讲成一个连贯的故事说给不在场的人听。\n'
          + '【怎么判断某一轮属于它】问三件事，有一条成立就属于：\n'
          + '① 抽掉这一轮，这件事会不会缺了关键的起因、过程或结果（会缺 = 它是承重砖）；\n'
          + '② 这一轮是否仍在回答同一个「发生了什么／为什么／后来怎样」；\n'
          + '③ 这一轮与这件事之间是否有明确的指代、因果、承诺或状态承接。\n'
          + '三条都不成立 = 那是并发的另一件事，不选。\n'
          + '⚠️ 时间挨着不是理由：同一小时可以并排跑着三件互不相干的事。\n'
          + '⚠️ 在哪个聊天窗口不是理由：中间哪怕插播闲聊、换了三个群、切回私聊，'
          + '只要因果链没断，就全部属于这件事；反过来同一个窗口里的另一条链不属于它。\n'
          + '⚠️ 内容重要、精彩、私密、情绪强烈，都不是理由——不属于这条因果链的，'
          + '再要紧也不选（它自会有它自己的卡）。\n'
          + '只输出 JSON 整数数组（一条都不属于就输出 []），不加解释，不用围栏。',
      },
      {
        role: 'user',
        content: `事件：${event.title}\n事件梗概（来自当日摘要）：\n${digest}\n\n候选轮次：\n${listing}`,
      },
    ];
    onWork?.(`事件选材模型请求（轮次 ${lower}–${upper}）`);
    const response = await waitForRead(ports.invokeGenerateCard(messages, { cardType: 'event-select', title: event.title }, { signal }), signal);
    signal?.throwIfAborted();
    const raw = cardTextFromResponse(response).replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    let picked;
    try { picked = JSON.parse(raw); } catch (_) {
      // 模型常在数组前后多写一句说明，原来整单按「返回非 JSON」失败，失败四次这件事就永久留在待办。
      // 只认整段里唯一的一个整数数组（越界的下面照旧丢掉）；找不到、或者有好几个对不上，仍按失败处理，拒答也一样是失败。
      const arrays = raw.match(/\[\s*(?:\d+\s*(?:,\s*\d+\s*)*)?\]/g) || [];
      const distinct = [...new Set(arrays.map((a) => a.replace(/\s+/g, '')))];
      // 夹在一段话里的空数组 [] 多半是拒答顺手带的，不当成「一条都不选」，照旧失败。
      if (distinct.length !== 1 || distinct[0] === '[]') throw new Error('事件选材返回非 JSON');
      picked = JSON.parse(distinct[0]);
    }
    if (!Array.isArray(picked)) throw new Error('事件选材返回非数组');
    const selectedBatch = [];
    for (const value of picked) {
      const index = value;
      // 默认拒绝：越界/非整数一律丢弃，绝不夹带本批之外的轮次
      if (typeof index === 'number' && Number.isInteger(index) && index >= lower && index <= upper) selectedBatch.push(index);
    }
    const accepted = ports.eventCards?.saveEventSelection(key, selectedBatch, lower, upper) || selectedBatch;
    onCheckpoint?.(`选材已完成至轮次 ${upper}`);
    for (const index of accepted) selected.add(index);
  }
  return [...selected].sort((a, b) => a - b).map((index) => turns[index]);
}

module.exports = { dependencies, generateEventPlan, searchEventHistory, selectEventTurns };

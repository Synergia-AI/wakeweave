// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');
const { heartbeatRuntime } = require('../../core/turn/heartbeat-context');
const { extractCardSummary } = require('../cards/event/event-card-store.js');

const { resolveSelection, evidenceWindows, datesOfEvent, queryTerms, dateOptions, rankWindows } = require('./recall-event.js');

// 事件卡按标题和编号进行精确召回。
// 两段式召回：先给候选摘要（本地检索+词法排序窗口预览），要全文再按编号取。
// 取材全部由 recall-event.js 的确定性函数完成；选择走默认拒绝门。
function buildRecallEventTool(getEvents, generate = null) {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'recall_event',
        description:
          '按需召回事件卡（不在常驻上下文里的往事）。两步用法：'
          + '第一步传 query（可加 dateFrom/dateTo 过滤），返回候选事件的标题、日期与相关片段预览；'
          + '第二步传 select=<事件编号>（可选 windows=[窗口号] 只取某几窗）取回原文。'
          + '日期类问题只信返回里的 dates 集合——那是真实出现过的日期，没有就是不知道，不要补一个。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '要找的往事关键词（第一步）' },
            dateFrom: { type: 'string', description: '限定起始日期 YYYY-MM-DD（可选）' },
            dateTo: { type: 'string', description: '限定结束日期 YYYY-MM-DD（可选）' },
            select: { type: 'string', description: '要取回全文的事件编号，如 EVT-20260917-01-…（第二步）' },
            windows: { type: 'array', items: { type: 'number' }, description: '只取这些窗口编号（1-2 个，配合 select）' },
          },
        },
      },
    },
    async execute(args, requestContext = null) {
      const withEvidence = (value, shown) => heartbeatRuntime(requestContext) ? { ...value,
        heartbeatEvidence: { kind: 'recall_event', eventIds: shown.filter(event =>
          String(event.content || event.summary || '').trim()).map(event => String(event.eventId)) },
      } : value;
      try {
        const events = getEvents();
        if (!events.length) return { result: '事件卡库当前为空。' };
        if (args?.select) {
          const resolved = resolveSelection(
            { select: String(args.select), ...(args.windows !== undefined ? { windows: args.windows } : {}) },
            {
              validIds: new Set(events.map((e) => String(e.eventId))),
              windowCountFor: (id) => evidenceWindows(events.find((e) => String(e.eventId) === id)?.content).length,
            },
          );
          const event = events.find((e) => String(e.eventId) === resolved.select);
          if (resolved.windows) {
            const windows = evidenceWindows(event.content);
            return withEvidence({
              result: `【${event.eventId}】${event.title}\n`
                + resolved.windows.map((i) => `─ 窗口 ${i} ─\n${windows[i].text}`).join('\n'),
            }, [event]);
          }
          return withEvidence({ result: `【${event.eventId}】${event.title}｜quoteEvidence=${event.quoteEvidence}\n${event.content}` }, [event]);
        }
        const query = String(args?.query || '').trim();
        if (!query) return { error: '需要 query（找事件）或 select（取原文）之一' };
        const from = String(args?.dateFrom || '');
        const to = String(args?.dateTo || '');
        // 日期门是唯一的硬准入，而且必须**可证**：给了日期范围时，拿不出任何
        // 证据不足以支持日期时拒收卡片。旧实现的 dates.length===0
        // 时不拒绝，无日期卡照样穿过日期门，与「日期过滤基于可证事实」正相反）。
        const inRange = events.filter((event) => {
          const dates = datesOfEvent(event);
          if (!from && !to) return true;
          if (!dates.length) return false;
           return dates.some((date) => (!from || date >= from) && (!to || date <= to));
        });
        if (!inRange.length) {
          return {
            result: `这个日期范围内没有可证属于它的事件卡（库内共 ${events.length} 张；`
              + '没有可证日期的卡不会被算进任何日期范围）。',
          };
        }
        // 语义判读：候选少时全给；候选多时**不截断**，
        // 而是把全部候选的编号+标题+日期+摘要首句分批交给模型做语义筛选，模型只回
        // 编号数组，本地按编号取材并过默认拒绝门。词法只用于排序，绝不决定谁能被看见。
        const terms = queryTerms(query);
        const scored = inRange
          .map((event) => {
            const haystack = `${event.title}\n${event.content}`.toLowerCase();
            let score = 0;
            for (const term of terms) if (haystack.includes(term)) score += 1;
            return { event, score };
          })
          .sort((a, b) => b.score - a.score
            || String(b.event.span?.startAt || '').localeCompare(String(a.event.span?.startAt || '')));
        const DIRECT_LIMIT = 12;
        let picked = scored.map((entry) => entry.event);
        let selectionNote = '';
        if (scored.length > DIRECT_LIMIT) {
          if (typeof generate !== 'function') {
            // 没有判读通道时**如实说**候选被按字面排序截断，不假装这就是全部
            picked = scored.slice(0, DIRECT_LIMIT).map((e) => e.event);
            selectionNote = `\n\n⚠️ 语义判读通道不可用，以下仅是按字面匹配度排前 ${DIRECT_LIMIT} 的`
              + `（共 ${scored.length} 张候选）。换个说法的卡可能不在其中，可用 dateFrom/dateTo 缩小范围重查。`;
          } else {
            const chosen = new Set();
            const BATCH = 60;
            for (let i = 0; i < scored.length; i += BATCH) {
              const batch = scored.slice(i, i + BATCH);
              // 默认拒绝门按本批证据建。全局
              // validIds，模型只看了这 60 张却能返回没见过的末批编号，只要碰巧
              // 是个全库合法 ID 就被接受——那就不是「只从眼前编号里选」了）
              const batchIds = new Set(batch.map(({ event }) => String(event.eventId)));
              const listing = batch.map(({ event }) => {
                const dates = datesOfEvent(event);
                const gist = String(event.summary || extractCardSummary(event.content) || '')
                  .replace(/\s+/g, ' ').slice(0, 90);
                return `${event.eventId}｜${event.title}｜${dates[0] || '日期不详'}｜${gist}`;
              }).join('\n');
              const messages = [
                {
                  role: 'system',
                  content: '你在为一次记忆召回挑选候选事件卡。下面是一批卡的'
                    + '「编号｜标题｜日期｜摘要首句」。选出**可能就是提问者要找的那件事**的编号。\n'
                    + '按语义判断，不要只看字面是否出现了查询词——同一件事常常换个说法：'
                    + '「棉裤」可能记成「高原织造局」，「那次吵架」可能记成「私聊兜底日志引发的崩溃」。\n'
                    + '宁可多选一两张相近的，也不要漏掉真正那张；完全无关的不要选。\n'
                    + '只输出 JSON 字符串数组（都不相关就输出 []），不加解释，不用围栏。',
                },
                { role: 'user', content: `要找的：${query}\n\n候选：\n${listing}` },
              ];
              // 判读失败不吞没候选：该批退回按字面取前几张，并在结果里如实说明
              try {
                const response = await generate(messages);
                const raw = String(
                  typeof response === 'string'
                    ? response
                    : (response?.choices?.[0]?.message?.content || ''),
                ).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
                if (!raw) throw new Error('判读返回空正文');
                const ids = JSON.parse(raw);
                if (!Array.isArray(ids)) throw new Error('判读返回非数组');
                for (const id of ids) {
                  const key = String(id).trim();
                  if (batchIds.has(key)) chosen.add(key); // 默认拒绝：不在**本批**展示过的编号一律丢弃
                }
              } catch (error) {
                for (const { event } of batch.slice(0, 3)) chosen.add(String(event.eventId));
                selectionNote = `\n\n⚠️ 部分候选的语义判读失败（${diagnosticError(error)}），该批已退回按字面取前几张。`;
              }
            }
            picked = scored.filter(({ event }) => chosen.has(String(event.eventId))).map((e) => e.event);
            if (!picked.length) {
              return {
                result: `在 ${scored.length} 张候选里没有判读出与「${query}」相关的事件卡。`
                  + '（宁可空手，不猜。换个说法或加 dateFrom/dateTo 再试。）',
              };
            }
          }
        }
        const shown = picked.slice(0, 8);
        const dated = dateOptions(shown);
        const lines = shown.map((event) => {
          // v1 旧卡的 record 里没有 summary 字段——就地从正文抽实质首段，
          // 不退回词法碎片，因为截断的片段可能残缺且夹杂字段名。
          const preview = String(event.summary || '').trim()
            || String(extractCardSummary(event.content) || '').slice(0, 300)
            || `${rankWindows(evidenceWindows(event.content), query)
              .slice(0, 2).map((w) => w.text.slice(0, 200)).join(' … ')}（无摘要，以上为片段）`;
          const dates = dated.find((d) => d.eventId === event.eventId)?.dates || [];
          const unresolved = /\*\*仍未解决\*\*\s*\n+\s*(?!无\s*$)\S/.test(String(event.content || ''));
          return `【${event.eventId}】${event.title}｜日期：${dates.join(', ') || '（无可证日期）'}`
            + `${unresolved ? '｜⚠ 有未解决项' : ''}\n${preview}`;
        });
        const more = picked.length > shown.length
          ? `\n\n（判读出 ${picked.length} 张相关，上面展开了前 ${shown.length} 张；其余编号：`
            + `${picked.slice(shown.length).map((e) => e.eventId).join('、')}）`
          : '';
        return withEvidence({
          result: `${lines.join('\n\n')}${more}${selectionNote}\n\n`
            + '（要完整原文：再调 recall_event，传 select=<编号>；只要某段传 windows=[窗口号]。'
            + '回答"哪天"只用上面日期集合里的值。）',
        }, shown);
      } catch (error) {
        return { error: `召回失败：${diagnosticError(error)}` };
      }
    },
  };
}

// 按需读取指定时段的已核验记忆。
// 可核验层从「永远背着」改成「要用时去取」。
//
// 第一步已经把过去几周的周投影从每轮上下文里拿掉（99,147 token，占该层 94%）——
// 逐字投影细到单句和单个行动，常驻上下文的容量开销高。但这些句子
// 本身是有 claim/event 证据支撑的原始事实，是用来**对质**的：哪天觉得某张卡讲错了，
// 把那一段的逐句记录调出来看。缺的只是这个口子。
//
// 结果有条数上限、可翻页；聊天 PID 只读已生成结果，缺失时投递 worker job。
function buildLookupVerifiedMemoryTool(lookupVerified) {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'lookup_verified_memory',
        description:
          '按日期调出「已核验记忆」的逐句原始记录，用来跟日卡/周卡对质。'
          + '这些句子有 claim/event 证据支撑，比卡细得多；它们不再每轮自动携带，需要时用这个工具取。'
          + '日投影传当天日期，周投影传那一周的周一日期。结果有条数上限，可用 offset 翻页。'
          + '若那一段还没整理过，本工具会就地开始整理并告知排队条数，稍后用同一日期再问一次即可取到。',
        parameters: {
          type: 'object',
          properties: {
            period: { type: 'string', description: '形如 2026-08-24 的日期；日投影用当天，周投影用那周的周一' },
            limit: { type: 'number', description: '本次最多返回多少句，缺省 80，上限 200' },
            offset: { type: 'number', description: '从第几句开始，用于翻页，缺省 0' },
          },
          required: ['period'],
        },
      },
    },
    async execute(args) {
      try {
        return lookupVerified({
          period: args?.period,
          limit: args?.limit,
          offset: args?.offset,
        });
      } catch (error) {
        return { error: `查询失败：${diagnosticError(error)}` };
      }
    },
  };
}

module.exports = { buildRecallEventTool, buildLookupVerifiedMemoryTool };

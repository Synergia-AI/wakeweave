// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../core/contracts/runtime-identity.cjs');
const { createHash } = require('node:crypto');
const { heartbeatBoundary } = require('../core/turn/heartbeat-context');

// ---------- 工具：search_memory ----------
// 搜索后端记忆搜索搜记忆 VFS：先地图后取原文、游标续翻、多条件组合。
// 结果一页文本原样透传，返回格式本来就给模型直接读。
// 记忆树只挂可查的日记和各级记忆卡，避免请求包和备份淹没真实资料。
// 聊天原文使用独立根目录，首次检索原文须先取得确认票。
const MEMORY_TREE_LAYOUT = '记忆树目录（path 照这个写）：日卡/2026/2026-10-08.md、日卡详细版/、周卡/、月卡/、'
  + `事件卡/、日记/（含 日记/${runtimeName('diaryArchiveDir')}/ ${runtimeName('diaryArchiveDescription')}）、fold-logs/、status-card/。`;

const RAW_TREE_LAYOUT = '原文树（source="raw"）：TG原文/transcript.jsonl（每行一轮：user 是对方原话，assistant 是你的回复，'
  + 'chatId 为负数是群）。';

function buildSearchMemoryTool(baoerSearch, rawSearch = null) {
  const rawTickets = new Set();
  const rawTicketOf = args => `raw-ok:${createHash('sha256').update(JSON.stringify([
    String(args?.pattern || ''), String(args?.query || ''), String(args?.mode || ''), String(args?.path || '')])).digest('hex').slice(0, 16)}`;
  const ownedBy = (client, args) => !!client && (
    [args?.cursor, args?.sourceCursor].some(c => c && client.authorizedCursors?.has(String(c).trim()))
    || (args?.operationId && client.authorizedOperations?.has(String(args.operationId).trim())));
  return {
    definition: {
      type: 'function',
      function: {
        name: 'search_memory',
        description:
          '在你的记忆文件树里全文搜索（日卡/周卡/月卡/事件卡/日记/折叠日志/状态履历）。'
          + '什么时候用：她问起往事、要核对细节、或你觉得某张卡讲错了——事件卡不在'
          + '常驻上下文里，只有搜才找得到。\n'
          + MEMORY_TREE_LAYOUT + '\n'
          + '【查询语义】pattern 是正则表达式，空格不是多个关键词的 AND：`甲 乙`只匹配原文里连着的甲、空格、乙；'
          + '找同一行先甲后乙可用`甲.*乙`，找任意一个词可用`甲|乙`，literal=true 则按整段字面原文匹配。'
          + '零命中只说明本次表达式在结果声明的覆盖范围没有命中，不说明这件事不存在；可以检查词形、表达式或换目录再搜。\n'
          + (rawSearch ? RAW_TREE_LAYOUT + '原文比卡片长得多也杂得多，卡片和日记里找不到时再搜原文；'
            + '第一次搜原文会先返回一张 rawConfirm 确认票，你想清楚确实要翻原文，再带着它原样调一次。群里不能搜原文。\n' : '')
          + '【两步用法】命中多时第一步只返回「哪些文件命中多少次」的地图，外加一个 '
          + '`cursor`（形如 "abc123.summary.u.all"）。**地图不是答案**，要原文必须带着'
          + '那个 cursor 再调一次：\n'
          + '· 取某几个文件的命中行 → `cursor` + `paths=["日卡/2026/2026-09-17.md"]`\n'
          + '· 取某几条命中的上下文 → `cursor` + `mode="inspect"` + `matchIndices=[3,7]`'
          + '（编号抄结果里 {match #N} 的 N）\n'
          + '· 翻下一页地图 → `cursor` + `mode="summary"`\n'
          + 'cursor 必须逐字照抄，不要改写；结果里若直接给了 `Next request` / '
          + '`Inspect samples` 的 JSON，照它填参数即可。命中很少时会直接给原文，无需第二步。'
          + '没有返回 cursor 时不要填 cursor；需要再查就用 pattern（可加 path）发起新搜索。'
          + 'cursor 是搜索服务返回的不透明凭据，不是页码、路径或自己编码的 Base64 JSON；hub_search 的结果也不能当 search_memory 的 cursor。'
          + '语义搜索用 concept/hybrid + query；慢搜索照抄 Next request 等待，得到候选后 inspect 原文，不把排名当事实。',
        parameters: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: '正则表达式；空格是字面空格，不是关键词AND。甲.*乙=同一行先甲后乙，甲|乙=任一词；literal=true 按整段原文匹配。带真实cursor续取时可省略' },
            path: { type: 'string', description: '限定子目录或文件（相对树根，如 事件卡/、日记/、日卡/2026/），缺省全树' },
            ...(rawSearch ? {
              source: { type: 'string', enum: ['memory', 'raw'], description: '省略=memory（卡片/日记/折叠日志）；raw=Telegram 原文，需要确认票' },
              rawConfirm: { type: 'string', description: '搜原文时，照抄上一次返回的 rawConfirm 确认票' },
            } : {}),
            query: { type: 'string', description: 'concept/hybrid 的自然语言问题；候选不是事实，随后 inspect 原文' },
            operationId: { type: 'string', description: 'await/cancel：照抄本次搜索返回的 operationId' },
            sourceCursor: { type: 'string', description: 'inspect 原文分页：照抄返回的 sourceCursor' },
            matchIndex: { type: 'number', description: 'inspect 一个候选：抄 #N 编号' },
            literal: { type: 'boolean', description: 'true=按字面原文匹配，不当正则解析' },
            mode: { type: 'string', enum: ['auto', 'summary', 'matches', 'inspect', 'concept', 'hybrid', 'await', 'cancel'], description: '省略=auto（命中少直接给原文，多则给地图）；summary=只要地图；matches=要逐条命中行；inspect=取指定命中的上下文（配 cursor+matchIndices）。concept=自然语言语义搜索；hybrid=原文与语义结合；await/cancel=照抄结果中的 operationId 续等/取消' },
            limit: { type: 'number', description: '结果条数上限（可选）' },
            cursor: { type: 'string', description: '仅逐字照抄search_memory结果给的真实游标；没有返回就省略，不自行构造或Base64编码。小量命中已给原文，不必续取' },
            paths: { type: 'array', items: { type: 'string' }, description: '配 cursor：只取这几个文件的命中行（路径抄地图里的原样）' },
            matchIndices: { type: 'array', items: { type: 'number' }, description: '配 cursor+mode=inspect：要展开的命中编号（抄 {match #N} 的 N），一次至多 5 个' },
          },
        },
      },
    },
    async execute(args, requestContext = null) {
      const heartbeat = heartbeatBoundary(requestContext);
      const pattern = String(args?.pattern || '').trim();
      const cursor = String(args?.cursor || '').trim();
      const mode = String(args?.mode || 'auto');
      const semantic = mode === 'concept' || mode === 'hybrid';
      const operation = mode === 'await' || mode === 'cancel';
      const query = String(args?.query || '').trim();
      const sourceCursor = String(args?.sourceCursor || '').trim();
      const operationId = String(args?.operationId || '').trim();
      if (operation ? !operationId : !(pattern || cursor || sourceCursor || (semantic && query))) {
        return { error: '首次搜索需 pattern 或语义 query；续取需 cursor/sourceCursor；await/cancel 需 operationId' };
      }
      const continuing = !!(cursor || sourceCursor || operation);
      let client = baoerSearch;
      if (rawSearch && (continuing ? ownedBy(rawSearch, args) : args?.source === 'raw')) {
        if (requestContext?.trustZone === 'family_group') {
          return { error: '群里不能搜原文（原文里有私聊的话）。卡片和日记照常可以搜：去掉 source 再搜一次。' };
        }
        if (!continuing) {
          const ticket = rawTicketOf(args);
          if (args?.rawConfirm !== ticket || !rawTickets.has(ticket)) {
            rawTickets.add(ticket);
            return { needsConfirm: true, rawConfirm: ticket,
              hint: '你要搜的是 TG/app 原文，不是卡片和日记。确实要翻原文，就用同样的 pattern/query/mode/path，'
                + '加上 source="raw" 和这张 rawConfirm 再调一次；卡片和日记里可能已经有，不搜原文就什么都不用做。' };
          }
        }
        client = rawSearch;
      }
      try {
        const request = operation ? { mode, operationId }
          : sourceCursor ? { mode: 'inspect', sourceCursor }
          : cursor ? { cursor }
          : semantic ? { mode, query } : { pattern, scope: 'strict' };
        if (!operation) {
          if (args?.path) request.path = String(args.path);
          if (args?.literal === true) request.literal = true;
          if (args?.mode) request.mode = String(args.mode);
          if (Number(args?.limit) > 0) request.limit = Math.min(100, Number(args.limit));
          if (Array.isArray(args?.paths) && args.paths.length) {
            request.paths = args.paths.map(String).slice(0, 20);
          }
          if (Array.isArray(args?.matchIndices) && args.matchIndices.length) {
            // 搜索后端合同：一次至多 5 条 inspect
            request.matchIndices = args.matchIndices.map(Number).filter(Number.isInteger).slice(0, 5);
          }
          if (Number.isInteger(args?.matchIndex)) request.matchIndex = args.matchIndex;
        }
        const { text, isError, heartbeatEvidence } = await client.search(request, heartbeat ? { signal: heartbeat.readSignal, withEvidence: true } : undefined);
        if (isError) {
          const hint = /CURSOR/.test(text) ? 'cursor 只能逐字照抄上一次结果里给的那一串；没有就去掉 cursor，用 pattern 重新搜。'
            : /PATH_NOT_FOUND/.test(text) ? (client === rawSearch ? RAW_TREE_LAYOUT : MEMORY_TREE_LAYOUT) : null;
          return { error: text.slice(0, 2000), ...(hint ? { hint } : {}) };
        }
        return { result: text, ...(heartbeatEvidence ? { heartbeatEvidence } : {}) };
      } catch (error) {
        if (heartbeat?.readSignal.aborted) throw heartbeat.readSignal.reason || error;
        // 字符串形式的空值、无效游标或目录参数会让同一请求反复失败，直接说明哪个字段需要调整。
        const hint = /游标|操作/.test(error.message)
          ? 'cursor 只能逐字照抄上一次结果里给的那一串；没有就去掉 cursor，用 pattern 重新搜。'
          : /路径越界/.test(error.message) ? MEMORY_TREE_LAYOUT : null;
        const invalidCursor = /未知记忆搜索游标/.test(error.message);
        return { error: `${invalidCursor ? '记忆搜索参数无效' : '记忆搜索暂时不可用'}：${error.message}`, ...(hint ? { hint } : {}) };
      }
    },
  };
}

module.exports = { buildSearchMemoryTool };

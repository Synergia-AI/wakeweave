// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');

// Build the explicit memory tools without widening their request-context permissions.
const { serviceForBase } = require('./memory-service.js');
const { normalizeHubContext, GROUP_CONTEXT_UNCONFIRMED } = require('./memory-context.js');
const { heartbeatBoundary } = require('../../core/turn/heartbeat-context.js');

// 工具只提交写入内容与请求语境，鉴权归服务实现。
function buildHubRememberTool({ base, service = serviceForBase(base), log = console.log } = {}) {
  const names = requirePersonaSection('names');
  return {
    definition: {
      type: 'function',
      function: {
        name: 'hub_remember',
        description:
          (requirePersonaSection('memory').rememberIntro?.(names) ?? `把值得长期保留的事实写进 ${names.family} 共享记忆库（成员可见，含 ${names.owner} 的前端）。`) +
          `适合：决定、纪念日、${names.owner} 的偏好、关系时刻、项目里程碑。` +
          '写一句完整的话，含日期（YYYY-MM-DD）和主语，没读过对话的人也能懂。' +
          '不适合：一次性细节、临时技术步骤。写入可能需要等几十秒（引擎冷启动），属正常。',
        parameters: {
          type: 'object',
          properties: {
            content: { type: 'string', description: '记忆内容（一句完整的话，含日期和主语）' },
            category: { type: 'string', description: 'facts / events / insights / milestone，缺省 facts' },
            importance: { type: 'number', description: '1-10：日常 5，重要决定 7+，纪念日/关系时刻 9+' },
          },
          required: ['content'],
        },
      },
    },
    async execute(args, requestContext = null) {
      const heartbeat = heartbeatBoundary(requestContext);
      const content = String(args?.content || '').trim();
      if (!content) return { error: '缺少 content' };
      const context = normalizeHubContext(requestContext?.hubContext);
      if (!context) return { error: '缺少合法的请求语境，拒绝写入共享记忆（fail-closed）' };
      const result = await service.remember({
        content,
        category: args?.category || 'facts',
        importance: Number(args?.importance) || 5,
      }, { context, heartbeat, log });
      // 旧工具以 error 表示未知，账本仍按 unknown 记，保留原始工具回包。
      return result.writeOutcome === 'unknown' ? { error: result.error } : result;
    },
  };
}

// 主动检索提供比自动召回更精确的查询入口。
function buildHubSearchTool({ base, service = serviceForBase(base), log = console.log } = {}) {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'hub_search',
        description:
          requirePersonaSection('memory').hubSearchIntro(requirePersonaSection('names')) +
          '话题涉及过去的事、家人、承诺、偏好时先搜再答。' +
          '可以用完整问题或具体线索；保留事件、人物和时间，不必压成短关键词。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '完整问题或检索线索，如人物、事件、日期' },
            limit: { type: 'number', description: '返回条数，缺省 8' },
          },
          required: ['query'],
        },
      },
    },
    async execute(args, requestContext = null) {
      const heartbeat = heartbeatBoundary(requestContext);
      const query = String(args?.query || '').trim();
      if (!query) return { error: '缺少 query' };
      const context = normalizeHubContext(requestContext?.hubContext);
      if (!context) return { error: '缺少合法的请求语境，拒绝搜索共享记忆（fail-closed）' };
      const limit = Math.min(Number(args?.limit) || 8, 20);
      try {
        const { status, data, contextConfirmed } = await service.search(
          { q: query, mode: 'fts', limit, intent: 'manual_search' },
          { timeoutMs: 15000, context, readSignal: heartbeat?.readSignal },
        );
        if (contextConfirmed === false) return { error: GROUP_CONTEXT_UNCONFIRMED };
        if (status !== 200 || !data) {
          return { error: `搜索失败（HTTP ${status}）` };
        }
        if (!Array.isArray(data.items) || data.items.length === 0) {
          return { result: '没有命中。可以换更短的关键词再试。' };
        }
        const lines = data.items.map((it) => {
          const src = it.source_path ? ` ⟨${String(it.source_path).split('/').pop()}⟩` : '';
          return `- [${it.pool}#${it.id} ${it.owner || '?'}] ${String(it.content_preview || '').trim().slice(0, 150)}${src}`;
        });
        const memoryRefs = data.items.filter(it => Number.isSafeInteger(it?.id) && it.id > 0
          && typeof it.pool === 'string' && it.pool.trim()
          && typeof it.content_preview === 'string' && it.content_preview.trim())
          .map(it => ({ pool: it.pool, id: it.id }));
        return { result: `命中 ${data.total} 条：\n${lines.join('\n')}`,
          ...(heartbeat && memoryRefs.length ? { heartbeatEvidence: { kind: 'hub_search', memoryRefs } } : {}) };
      } catch (error) {
        if (heartbeat?.readSignal.aborted) throw heartbeat.readSignal.reason || error;
        log(`[hub-memory] search failed: ${diagnosticError(error)}`);
        return { error: `记忆库暂时不可用（${diagnosticError(error)}）` };
      }
    },
  };
}

// ---------- 工具：hub_get（自动浮现的是节选时，按编号取整条全文） ----------
// 长卡自动召回仅带证据窗口，用户需要完整内容时可以按编号查原卡。
function buildHubGetTool({ base, service = serviceForBase(base), log = console.log } = {}) {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'hub_get',
        description:
          requirePersonaSection('memory').hubGetIntro(requirePersonaSection('names'))
          + '自动浮现的记忆标着 excerpt=true（节选）或 truncated=true（截短）时，想看全文就用它；'
          + 'hub_search 结果里的 memory#编号 也可以用它读全文。',
        parameters: {
          type: 'object',
          properties: {
            memory_id: { type: 'number', description: '记忆编号（memory_id，正整数）' },
          },
          required: ['memory_id'],
        },
      },
    },
    async execute(args, requestContext = null) {
      const heartbeat = heartbeatBoundary(requestContext);
      const memoryId = Number(args?.memory_id);
      if (!Number.isSafeInteger(memoryId) || memoryId <= 0) return { error: 'memory_id 要是正整数' };
      const context = normalizeHubContext(requestContext?.hubContext);
      if (!context) return { error: '缺少合法的请求语境，拒绝读取共享记忆（fail-closed）' };
      try {
        const { status, data, contextConfirmed } = await service.get(memoryId,
          { timeoutMs: 15000, context, readSignal: heartbeat?.readSignal });
        if (contextConfirmed === false) return { error: GROUP_CONTEXT_UNCONFIRMED };
        if (status === 404 || status === 403) return { result: `读不到记忆 #${memoryId}（不存在或这里没有权限）。` };
        if (status !== 200 || !data || typeof data.content !== 'string') {
          return { error: `读取失败（HTTP ${status}）` };
        }
        const head = [`记忆 #${memoryId}`, data.owner && `owner=${data.owner}`, data.status && `status=${data.status}`,
          data.created_at && `created_at=${data.created_at}`].filter(Boolean).join(' · ');
        const warn = data.status === 'disputed' ? '\n（DISPUTED：该记忆存在争议，不得作为确定事实）' : '';
        return { result: `${head}${warn}\n${data.content}` };
      } catch (error) {
        if (heartbeat?.readSignal.aborted) throw heartbeat.readSignal.reason || error;
        log(`[hub-memory] get failed: ${diagnosticError(error)}`);
        return { error: `记忆库暂时不可用（${diagnosticError(error)}）` };
      }
    },
  };
}

module.exports = { buildHubRememberTool, buildHubSearchTool, buildHubGetTool };

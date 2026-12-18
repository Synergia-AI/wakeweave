// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 同一内存存储可直接注入，也可在 fetch 边界作为不监听端口的 HTTP 服务。
function fixture() {
  const calls = [];
  const writes = [];
  const receipts = [];
  const cards = [];
  const service = {
    type: 'fixture',
    base: 'https://memory.example.invalid/v1',
    adapter: 'engine_bridge',
    async health() {
      return { backend: 'hub', connection: 'connected', mode: 'configured', writable: true };
    },
    async search({ q }, { context }) {
      const items = cards.filter(card => card.context === context && card.content.includes(q))
        .map(({ id, content }) => ({ pool: 'memory', id, content_preview: content }));
      return { status: 200, data: { items, total: items.length, trace_id: 7 } };
    },
    async get(id, { context }) {
      const card = cards.find(card => card.id === id && card.context === context);
      return card ? { status: 200, data: { content: card.content } } : { status: 404, data: {} };
    },
    async watch() { return { status: 200, data: { points: [] } }; },
    async receipt(id, body) {
      receipts.push({ id, body });
      return { status: 201, data: {} };
    },
    async remember({ content }, { context }) {
      writes.push({ content, context });
      if (content === '待核对') return { writeOutcome: 'manual_review', error: '待核对' };
      if (content === '无回包') return { writeOutcome: 'unknown', error: '超时' };
      if (cards.some(card => card.content === content && card.context === context)) {
        return { writeOutcome: 'rejected', result: '重复' };
      }
      cards.push({ content, context, id: cards.length + 1 });
      return { writeOutcome: 'stored', result: '已记住' };
    },
  };

  async function fetch(url, options) {
    const req = new Request(url, options);
    calls.push(req);
    const { pathname, searchParams } = new URL(url);
    const path = pathname.slice('/v1'.length);
    const context = req.headers.get('X-Hub-Context');
    const headers = context ? { 'X-Hub-Effective-Context': context } : {};
    const query = req.method === 'POST' ? await req.json() : Object.fromEntries(searchParams);
    if (path === '/api/status') {
      const { mode, writable } = await service.health();
      return Response.json({ instance: { mode, writable } });
    }
    if (path === '/api/search' && query.q === 'connectivity-probe') return Response.json({ items: [], total: 0 });
    if (path === '/api/memories' && req.method === 'POST') {
      const { writeOutcome } = await service.remember(query, { context });
      if (writeOutcome === 'stored') return Response.json({ memory_id: cards.length }, { status: 201, headers });
      if (writeOutcome === 'unknown') throw new Error('超时');
      const code = writeOutcome === 'manual_review' ? 'duplicate_or_similar_private' : 'duplicate_exact';
      return Response.json({ code }, { status: 409, headers });
    }
    let reply;
    if (path === '/api/search') reply = await service.search(query, { context });
    else if (path === '/api/memories/1') reply = await service.get(1, { context });
    else if (path.endsWith('/watch')) reply = await service.watch(query, { context });
    else if (path === '/api/recall-traces/7/receipts') reply = await service.receipt(7, query);
    else throw new Error('未登记请求');
    return Response.json(reply.data, { status: reply.status, headers });
  }

  return { service, calls, writes, receipts, fetch };
}

module.exports = { fixture };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 仅用合成数据模拟不同授权范围，不需要外部实例。
const context = 'group:telegram:-812';
const header = 'X-Hub-Effective-Context';
const query = 'quartzbuoy';
const fragment = { memoryHubBase: 'http://memory:8430', memoryHubServiceToken: 'a'.repeat(64) };
const cards = ['shared', 'private'].map((label, index) =>
  ({ pool: 'memory', id: index + 1, content_preview: query + ' ' + label + ' card' }));
const search = { dm: { total: 2, items: cards }, group: { total: 1, items: cards.slice(0, 1) } };
const confirmed = { [header]: context };
const mismatched = { [header]: 'dm' };
function responses(id) {
  function reply(headers, group = false, error = null) {
    const status = error || (group && id === 2 ? 404 : 200);
    const payload = id ? { content: cards[id - 1].content_preview } : search[group ? 'group' : 'dm'];
    return { status, headers, body: JSON.stringify(status === 404 ? {} : payload) };
  }
  return {
    confirmed: reply(confirmed, true), legacy: reply({}), mismatched: reply(mismatched),
    duplicate: reply([[header, context], [header, context]]), dm: reply({}),
    authentication_required: reply({}, false, 401), invalid_identity: reply({}, false, 403),
  };
}

module.exports = {
  fragment, service_contexts: [context],
  requests: [{ name: 'enabled_group', context, headers: {
    Authorization: 'Bearer ' + fragment.memoryHubServiceToken, 'X-Hub-Context': context,
  } }],
  group_recall: { response_header: header, query, responses: {
    legacy: { status: 200, headers: {}, memory_ids: [1, 2] },
    confirmed: { status: 200, headers: confirmed, memory_ids: [1] },
    mismatched: { status: 200, headers: mismatched, memory_ids: [1, 2] },
  } },
  machine_group_reads: { cards, query, search },
  tool_responses: {
    search: { method: 'GET', path: '/api/search', query, responses: responses() },
    'search-post': { method: 'POST', path: '/api/search', query: query.repeat(34), responses: responses() },
    detail: { method: 'GET', path: '/api/memories/2', id: 2, responses: responses(2) },
    'detail-shared': { method: 'GET', path: '/api/memories/1', id: 1, responses: responses(1) },
  },
};

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createEventProviderCall } = require('../../../../apps/workers/agent-event-worker.js');

test('事件请求保留成对表情，去掉落单代理字符并记一行', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('离线测试禁用网络请求'); });
  const endpoint = 'https://station-a.example.invalid/v1/chat/completions';
  const extraHeaders = { 'x-opencode-session': 'offline-events' };
  const extraBody = { reasoning_effort: 'low' };
  const messages = [
    { role: 'system', content: '完整的🦊' },
    { role: 'user', content: '甲\uD83D乙\uDC00丙🦊' },
  ];
  const logs = [];
  const requests = [];
  const call = createEventProviderCall({
    endpoint, apiKey: 'offline-a', model: 'model-a', station: 'station-a',
    extraHeaders, extraBody,
    log: (line) => logs.push(line),
    fetchImpl: async (url, init) => {
      requests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return { ok: true, text: async () => '{"choices":[{"message":{"content":"合成事件"}}]}' };
    },
  });
  const result = await call(messages, {});
  assert.equal(result._providerMeta.station, 'station-a');
  assert.deepEqual(requests, [{
    url: endpoint,
    headers: { Authorization: 'Bearer offline-a', 'Content-Type': 'application/json', ...extraHeaders },
    body: {
      model: 'model-a', ...extraBody,
      messages: [messages[0], { role: 'user', content: '甲乙丙🦊' }],
    },
  }]);
  assert.equal(messages[1].content, '甲\uD83D乙\uDC00丙🦊');
  assert.deepEqual(logs.filter((line) => line.includes('半截表情')), ['[event-provider] event-1 去掉 2 个被截断的半截表情']);
});

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { completion } = require('../../apps/scripts/fixtures/openai-model-api.cjs');

test('公开快照从示例选择装配引擎，使用合成传输完成私聊回合', async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'public-engine-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const state = name => path.join(scratch, name);
  const root = path.resolve(__dirname, '../..');
  const { sharedSelection, sharedPath } = require('../../core/config/deploy-root.js');
  assert.deepEqual(sharedSelection(), { root: path.join(root, 'shared'), source: 'bundled' });
  assert.equal(sharedPath('owner-care', 'owner-care.cjs'), path.join(root, 'shared/owner-care/owner-care.cjs'));
  assert.equal(typeof require(sharedPath('coord', 'client.cjs')).createCoordClient, 'function');
  const { loadImpulseTable } = require('../../heartbeat/policy/heartbeat-impulse.js');
  assert.equal(loadImpulseTable().version, 1);

  const requestText = '你好，请确认你能读到这条测试消息。';
  let reply = '收到了。';
  const requests = [];
  const fetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = fetch; });
  globalThis.fetch = async (url, options) => {
    // 请求始终停在这个内存替身里，包括传输初始化。
    if (String(url) === 'http://127.0.0.1:1/') throw new Error('离线传输初始化');
    assert.equal(String(url), 'https://model.invalid/v1/chat/completions');
    requests.push(JSON.parse(options.body));
    return Response.json(completion(reply));
  };

  const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');
  require('../../apps/shared/install-agent-persona-pack.js');
  require('../../apps/shared/install-agent-deploy-profile.js');
  const { owner } = requirePersonaSection('names');
  assert.equal(owner, '林禾');
  const { createEngineCore } = require('../../apps/engine/engine-core.js');
  const historyFile = state('history.json');
  const engine = createEngineCore({
    config: {
      backendMode: 'openrouter', privateUserIds: ['7'], privateStreaming: false,
      model: 'example-model', memoryHub: false, heartbeatEnabled: false,
      memoryCardDir: state('cards'), memoryFoldLogDir: state('fold-log'),
      memoryWorkerQueueDir: state('queue'),
    },
    env: { NEWAPI_KEY: '离线占位值', NEWAPI_URL: 'https://model.invalid' },
    stateFiles: {
      historyFile, circuitFile: state('circuit'), usageLogFile: state('usage.jsonl'),
    },
    log() {},
  });
  try {
    await engine.ready;
    const answer = await engine.ask([{ type: 'text', text: requestText }], 10, null,
      { source: 'telegram', trustZone: 'dm', senderId: '7', chatId: '7', senderIsBot: false });
    assert.equal(answer, reply);
    assert.equal(requests.length, 1);
    assert.ok(JSON.stringify(requests[0].messages).includes(requestText));
    const toolNames = requests[0].tools.map(tool => tool.function.name);
    assert.ok(toolNames.includes('lookup_verified_memory'));
    assert.ok(toolNames.includes('recall_event'));
    const history = fs.readFileSync(historyFile, 'utf8');
    assert.ok(history.includes(requestText) && history.includes(reply));
    // 公开用户可能不说中文。短英文回复要原样送达，不能被当成残句重抽。
    if (fs.existsSync(path.join(root, 'public-export.lock.json'))) {
      reply = 'Got it, thanks!';
      assert.equal(await engine.ask([{ type: 'text', text: 'Hello, can you read this?' }], 11, null,
        { source: 'telegram', trustZone: 'dm', senderId: '7', chatId: '7', senderIsBot: false }), reply);
      assert.equal(requests.length, 2);
    }
  } finally {
    await engine.close();
  }
});

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
require('../../../../apps/shared/install-agent-deploy-profile.js');
const { runtimeName } = require('../../../../core/contracts/runtime-identity.cjs');

const day = '2026-12-01';
const at = `${day}T04:00:00.000Z`;
const invocation = 'b'.repeat(32);
const quote = '今天把合成实验里的第一片叶子收好了';
const card = `**摘要**\n${'合成实验记录了一张叶子从拾起到归档的完整经过。'.repeat(14)}
**经过**
实验者写下结果。
**关键原话**
- 输入：「${quote}」（msgRef=${at}|chat=2|msg=3）
<!-- event-intimate: false -->`;

function seed(root, empty) {
  fs.mkdirSync(root);
  const cards = path.join(root, 'cards');
  const config = {
    memoryCardDir: cards, memoryEventsInSeparateWorker: true,
    foldModelChain: ['A', 'B'].map(key => `${runtimeName('backgroundStation' + key)}:fixture`),
  };
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config));
  const history = path.join(root, runtimeName('conversationHistoryFile'));
  fs.writeFileSync(history, JSON.stringify({ rounds: [], summaryHistory: empty ? [] : [{
    id: 'source-fixture', at, text: quote, sourceRange: { startAt: at, endAt: at },
  }] }));
  if (!empty) fs.writeFileSync(history + '.transcript.jsonl', JSON.stringify({
    type: 'turn', at, chatId: '2', senderId: '4', sourceMessageId: '3', user: quote, assistant: '已记录实验。',
  }) + '\n');
  return { cards, state: history + '.event-worker' };
}

function providerEnv() {
  return Object.fromEntries(['A', 'B'].flatMap(key => [
    [runtimeName(`backgroundStation${key}KeyEnv`), `fixture-${key}`],
    [runtimeName(`backgroundStation${key}UrlEnv`), `https://station-${key.toLowerCase()}.example.invalid/v1/chat/completions`],
  ]));
}

function installFetchFixture(hang) {
  Date.now = () => Date.parse('2026-12-02T08:00:00.000Z');
  if (hang === 'history-turns' || hang === 'history-plan') {
    require('../../../../apps/shared/install-agent-persona-pack.js');
    const { MemoryCardManager } = require('../../../../memory/cards/period/memory-card-manager.js');
    const original = MemoryCardManager.prototype._searchEventHistory;
    MemoryCardManager.prototype._searchEventHistory = function (input) {
      this.searchEventHistory = ({ phase }) => {
        if (hang !== `history-${phase}`) return { spans: [], eventIds: [] };
        process.send({ stage: hang });
        return new Promise((_, reject) => {
          const search = setInterval(() => {}, 1000);
          input.signal.addEventListener('abort', () => {
            clearInterval(search);
            reject(input.signal.reason);
          }, { once: true });
        });
      };
      return original.call(this, input);
    };
  }
  global.fetch = async (url, init) => {
    const { messages } = JSON.parse(init.body);
    const system = messages.find(message => message.role === 'system').content;
    const material = messages.find(message => message.role === 'user').content;
    let content;
    let stage;
    if (system.includes('事件拆分器')) {
      stage = 'plan';
      const sourceId = /【source=([^｜】]+)/u.exec(material)[1];
      content = JSON.stringify([{ title: '叶子实验', sourceIds: [sourceId], startAt: at, endAt: at, continues: null }]);
    } else if (system.includes('挑选材料')) {
      stage = 'selection';
      content = '[0]';
    } else {
      stage = 'card';
      content = card;
    }
    process.send({ stage, station: new URL(url).hostname });
    const text = () => JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }] });
    if (hang !== stage) return { ok: true, text: async () => text() };
    return { ok: true, text: () => new Promise((_, reject) => {
      // 等待中的假连接要像活动套接字一样让事件循环保持存活。
      const socket = setInterval(() => {}, 1000);
      init.signal.addEventListener('abort', () => {
        clearInterval(socket);
        fs.writeFileSync(path.join(process.env.AGENT_DEPLOY_ROOT, 'aborted'), stage);
        reject(init.signal.reason);
      }, { once: true });
    }) };
  };
}

module.exports = { seed, providerEnv, invocation };
if (process.env.WORKER_STOP_FETCH_FIXTURE) installFetchFixture(process.env.WORKER_STOP_FETCH_FIXTURE);

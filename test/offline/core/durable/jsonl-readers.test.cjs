// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AgyClient } = require('../../../../providers/agy/legacy-cli/agy-client.js');
const { readJsonl } = require('../../../../memory/cards/event/event-card-index-io.js');

function ledger(t, text) {
  const dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'jsonl-'));
  t.after(() => dir.remove());
  const file = path.join(dir.path, 'records.jsonl');
  fs.writeFileSync(file, text);
  const read = fs.readFileSync;
  const reads = [];
  t.mock.method(fs, 'readFileSync', (source, ...rest) => {
    if (source === file) reads.push(source);
    return read(source, ...rest);
  });
  t.after(() => assert.deepEqual(reads, [], '追加账本不可整份读入字符串'));
  return file;
}

test('旧命令行会话跨块计数，保留本轮最后一份结果、坏行计数和工具证据', t => {
  const answer = content => ({ type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content });
  const prior = JSON.stringify(answer('旧'.repeat(2048))) + '\n\n';
  const file = ledger(t, prior.repeat(200));
  const client = Object.create(AgyClient.prototype);
  client._transcriptPath = () => file;
  const baseline = client._transcriptLineCount('local');
  assert.equal(baseline, 200);
  const tool = { type: 'CODE_ACTION', source: 'MODEL', content: '修改记录' };
  const last = answer('末行'.repeat(12000));
  fs.appendFileSync(file, '\n{\n' + [answer('草稿'), tool, last].map(v => JSON.stringify(v)).join('\n'));
  assert.deepEqual(client._replyFromTranscript('local', baseline),
    { reply: last.content, newEntries: 4, toolEntries: [tool] });
});

test('事件卡索引逐行解析，保留跨块原文和未换行的末行，解析能力缺失继续抛错', t => {
  const first = { text: '跨块'.repeat(15000) };
  const file = ledger(t, JSON.stringify(first) + '\n\n{\n  {"version":2}  ');
  assert.deepEqual(readJsonl(file), [first, { version: 2 }]);
  const code = 'SOURCE_REVISION_JSON_RUNTIME_UNAVAILABLE';
  assert.throws(() => readJsonl(file, () => { throw Object.assign(new Error(), { code }); }), { code });
});

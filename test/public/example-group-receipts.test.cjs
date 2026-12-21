// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

async function groupReceipts() {
  const { installPersonaPack } = require('../../core/contracts/persona-pack.js');
  const { personaPack } = require('../../persona/example/index.js');
  installPersonaPack(personaPack);
  const { agentCommand } = require('../../core/contracts/runtime-identity.cjs');
  const { createGroupGateCommand } = require('../../channels/telegram/group/bridge-dynamic-groups.cjs');
  const { createGroupWake } = require('../../channels/telegram/group/group-wake.js');
  const replies = [];
  const groups = {};
  const chatId = '-1234';
  const command = createGroupGateCommand({
    PRIVATE_USERS: new Set(['41']), ALLOWED_GROUPS: new Map(),
    readDynamicGroups: () => groups, writeDynamicGroups: rows => Object.assign(groups, rows),
    async sendMessage(chat, text, id) { assert.equal(chat, chatId); replies.push([id, text]); },
  });
  for (const [id, from, action] of [[1, '41', 'quiet'], [2, '42', 'all'], [3, '41', 'all'], [4, '41', 'off']]) {
    assert.equal(await command({ message_id: id }, '/' + agentCommand(action), chatId, from, true), true);
  }
  const wake = createGroupWake();
  const identity = { botId: '71', botUsername: 'fixture_bot' };
  assert.equal(wake.isAddressed({ ...identity, text: '测试普通消息' }), false);
  for (const input of [{ text: 'agent' }, { text: '@fixture_bot' }, { replyToId: '71' }]) {
    assert.equal(wake.isAddressed({ ...identity, ...input }), true);
  }
  console.log(JSON.stringify(replies));
}

if (process.argv[2] === '--fixture') {
  groupReceipts().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  test('示例人格按控制台语言给出群设置确认和人类权限拒绝', t => {
    const root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'example-receipts-'));
    t.after(() => root.remove());
    const consoleDir = path.join(root.path, 'console');
    fs.mkdirSync(consoleDir);
    for (const [locale, quiet, rejection, all, offline] of [
      ['zh-CN', /点名（例如 agent）、@ 机器人或回复它的消息/u, /仅配置的人类/u, /全部消息接收/u, /下线/u],
      ['en', /address it by name \(for example, agent\), @mention it, or reply to one of its messages/u, /Only the configured owner/u,
        /receives all messages/u, /is now offline/u],
    ]) {
      fs.writeFileSync(path.join(consoleDir, 'preferences.json'), JSON.stringify({ locale }));
      const result = spawnSync(process.execPath, [__filename, '--fixture'], {
        encoding: 'utf8', env: { ...process.env, AGENT_DEPLOY_ROOT: root.path },
      });
      assert.equal(result.status, 0, result.stderr);
      const replies = JSON.parse(result.stdout.trimEnd().split('\n').at(-1));
      assert.deepEqual(replies.map(([id]) => id), [1, 2, 3, 4]);
      [quiet, rejection, all, offline].forEach((phrase, index) => assert.match(replies[index][1], phrase));
    }
  });
}

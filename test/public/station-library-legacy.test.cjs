// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { installDeployProfile } = require('../../core/contracts/deploy-profile.js');
const { installPersonaPack } = require('../../core/contracts/persona-pack.js');
const { deployProfile } = require('../../deploy/profiles/example/index.cjs');
const example = require('../../persona/example/index.js');
const { resolveProviderConfiguration } = require('../../providers/routing/engine-provider-registry.js');
const { backgroundChainTiers } = require('../../providers/routing/background-stations.js');
const { createConfigJsonStore } = require('../../core/config/config-json-store.js');
const { persistSelectedModel } = require('../../core/config/model-settings.js');

test('无线路库文件时锁定站表、群正文提示词、后台日志和旧配置落盘字节', (t) => {
  installDeployProfile(deployProfile);
  installPersonaPack(example.personaPack);
  const { buildGroupBatchRequest } = require('../../channels/telegram/group/group-prompt.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'station-legacy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { NEWAPI_KEY: 'offline-fixture-a', NEWAPI_URL: 'https://first.invalid',
    OPENROUTER_API_KEY: 'offline-fixture-b' };
  const config = {
    primaryProvider: 'newapi', model: 'example-main', groupModel: 'example-group',
    modelPresets: { newapi: { label: '示例入口', main: 'example-main' } },
    foldModelChain: ['openrouter:fixture-fold'],
  };
  const file = path.join(root, 'config.json');
  fs.writeFileSync(file, JSON.stringify(config) + '\n');
  const log = [];
  const registry = resolveProviderConfiguration(config, env, { root });
  const background = backgroundChainTiers({ config, env, root, log: (line) => log.push(line) });
  // 仍钉旧版包装。群回复改交正文，分别锁定提示和其余四项，避免提示改版掩盖线路变化。
  const prompt = buildGroupBatchRequest([{
    senderId: '7', senderName: '示例成员', messageId: 21, text: '本周还书。', sentAt: 1796083200000, chatTitle: '示例群',
  }], { backendMode: 'openrouter', ownerIds: ['7'], chatId: '-7', presence: '示例成员', packaging: 'legacy' });
  persistSelectedModel(createConfigJsonStore(file), (line) => log.push(line), 'main', 'newapi:example-next', 'newapi');
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  assert.equal(hash(registry), 'af1cb518a6dc6cfc6b2023f75d618362284f846f3ca9e9dde3acd2fe84994576');
  assert.equal(hash(background), '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945');
  assert.equal(hash(log), '82dbad254e2a31568a2b118f5421b8cf5f4bd3800ef019b12a9c839a2612b745');
  assert.equal(hash(fs.readFileSync(file, 'utf8')), '5ae97bd8d3bb47d2f3c0c15788a654cc69dcc56521fb0d43cc13eaaee988f048');
  assert.equal(hash(prompt), '9b7814dab1a925b25f115ad92d1b5821214d15be63524d61271d778ae6c036bb');
  assert.deepEqual(fs.readdirSync(root), ['config.json']);
});

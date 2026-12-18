// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
require('../../../apps/shared/install-agent-deploy-profile.js');
const { runtimeName } = require('../../../core/contracts/runtime-identity.cjs');
const { resolveProviderConfiguration } = require('../../../providers/routing/engine-provider-registry.js');
const { backgroundProviders, backgroundChainTiers } = require('../../../providers/routing/background-stations.js');

const station = (letter) => runtimeName(`backgroundStation${letter}`);
const stations = ['A', 'B', 'C', 'D'].map(station);
const env = {
  [runtimeName('backgroundStationAKeyEnv')]: 'offline-a',
  [runtimeName('backgroundStationAUrlEnv')]: 'https://station-a.example.invalid/zen/v1/',
  [runtimeName('backgroundStationBKeyEnv')]: 'offline-b',
  [runtimeName('backgroundStationBUrlEnv')]: 'https://station-b.example.invalid/v1',
  [runtimeName('backgroundStationCKeyEnv')]: 'offline-c',
  [runtimeName('backgroundStationCUrlEnv')]: 'https://station-c.example.invalid/v1/',
  [runtimeName('backgroundStationDKeyEnv')]: 'offline-d',
  [runtimeName('backgroundStationDUrlEnv')]: 'https://station-d.example.invalid/',
};

test('四站按现役顺序注册，引擎折叠和核验都能选中', () => {
  const foldModelChain = stations.map((name, index) => `${name}:model-${index}`);
  const semanticVerifierChain = foldModelChain.toReversed();
  const background = backgroundProviders({ env });
  assert.deepEqual(background.map(({ name }) => name), stations);
  assert.deepEqual(background.map(({ url }) => url), [
    'https://station-a.example.invalid/zen/go/v1/chat/completions',
    'https://station-b.example.invalid/v1/chat/completions',
    'https://station-c.example.invalid/v1/chat/completions',
    'https://station-d.example.invalid/v1/chat/completions',
  ]);
  assert.deepEqual(background.map(({ apiKey }) => apiKey), ['offline-a', 'offline-b', 'offline-c', 'offline-d']);
  assert.deepEqual(background.map(({ extraBody }) => extraBody), [{}, { reasoning_effort: 'low' }, { enable_thinking: false }, {}]);
  assert.deepEqual(background[0].extraHeaders, { 'x-opencode-session': runtimeName('foldSessionHeader') });
  const result = resolveProviderConfiguration({ foldModelChain, semanticVerifierChain, primaryProvider: station('A') }, env);
  assert.deepEqual(result.availableProviders.filter(({ name }) => stations.includes(name)), background);
  assert.deepEqual(result.foldModelChain, foldModelChain);
  assert.deepEqual(result.semanticVerifierChain, semanticVerifierChain);
});

test('卡片按 foldModelChain 的顺序和模型名取档，未配置的档位记录后跳过', () => {
  const config = {
    foldModelChain: [
      `${station('D')}: model-d`,
      'unknown:model-x',
      `${station('B')}: model-b`,
      `${station('C')}: model-c`,
      `${station('A').toUpperCase()}: model-a`,
    ],
  };
  const messages = [];
  const withoutB = { ...env, [runtimeName('backgroundStationBKeyEnv')]: '' };
  const tiers = backgroundChainTiers({ env: withoutB, config, session: 'offline-cards', log: (line) => messages.push(line) });
  assert.deepEqual(tiers.map(({ station: name, model }) => [name, model]), [
    [station('D'), 'model-d'], [station('C'), 'model-c'], [station('A'), 'model-a'],
  ]);
  assert.deepEqual(tiers[1].extraBody, { enable_thinking: false });
  assert.deepEqual(tiers[2].extraHeaders, { 'x-opencode-session': 'offline-cards' });
  assert.equal(messages.length, 2);
  assert.ok(messages.every((line) => line.endsWith('跳过')));
  assert.deepEqual(backgroundChainTiers({ env }), []);
});

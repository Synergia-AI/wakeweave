// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
require('../../../../apps/shared/install-agent-deploy-profile.js');
require('../../../../apps/shared/install-agent-persona-pack.js');

const assert = require('node:assert/strict');
const test = require('node:test');
const { OpenRouterClient } = require('../../../../apps/engine/composition/openrouter-client.js');
const bridge = require('../../../../apps/engine/composition/bridge-memory-composition.js');
const semantic = require('../../../../apps/engine/composition/semantic-runtime-composition.js');
const history = require('../../../../apps/engine/composition/conversation-history-composition.js');

const options = Object.freeze({ limit: 3 });
const ids = Object.freeze(['id-1', 'id-2']);
const rounds = Object.freeze([{ user: '合成输入' }]);
const client = {};
const cases = [
  [bridge, 'maintainMemoryCards', [options]],
  [bridge, 'enqueueFoldedRounds', [rounds], 'enqueueMemoryRounds'],
  [bridge, 'organizeFoldedRounds', [rounds]],
  [bridge, 'maintainLegacyMemoryCards', []],
  [bridge, 'invalidateMemoryCards', [ids, '合成原因']],
  [bridge, 'writeMemoryContextSnapshot', []],
  [bridge, '_readMemoryContextSnapshot', [], 'readMemoryContextSnapshot'],
  [semantic, 'maintainSemanticPackets', [ids]],
  [semantic, 'maintainSemanticMemory', []],
  [semantic, 'queueSemanticPartialReview', ['id-1']],
  [semantic, '_verifiedLookupIdentity', [options], 'verifiedLookupIdentity'],
  [semantic, '_verifiedLookupSourceVersion', [], 'verifiedLookupSourceVersion'],
  [semantic, 'lookupVerifiedMemory', [options]],
  [semantic, 'processVerifiedLookup', [options]],
  [history, 'runMemoryFoldOnce', ['commit-1']],
  [history, 'hasMemoryFoldCommit', ['commit-1']],
  [history, 'recoverMemoryFoldRounds', ['commit-1']],
  [history, '_proofreadFoldSummary', [options], 'proofreadFoldSummaryWithClient'],
  [history, '_correctFoldSummary', [options], 'correctFoldSummaryWithClient'],
];

for (const [owner, name, args, delegate = name] of cases) {
  test(name + ' 原样传参与返回', async t => {
    const receipt = {};
    const spy = t.mock.method(owner, delegate, () => receipt);
    const result = OpenRouterClient.prototype[name].call(client, ...args);
    const asyncMethod = ['maintainMemoryCards', 'maintainLegacyMemoryCards', 'organizeFoldedRounds',
      'maintainSemanticPackets', 'maintainSemanticMemory', 'processVerifiedLookup',
      '_proofreadFoldSummary', '_correctFoldSummary'].includes(name);
    assert.equal(result instanceof Promise, asyncMethod);
    assert.equal(await result, receipt);
    assert.equal(spy.mock.callCount(), 1);
    const expected = name === '_verifiedLookupIdentity' ? args : [client, ...args];
    const actual = spy.mock.calls[0].arguments;
    assert.equal(actual.length, expected.length);
    expected.forEach((arg, i) => assert.equal(actual[i], arg));
  });
}

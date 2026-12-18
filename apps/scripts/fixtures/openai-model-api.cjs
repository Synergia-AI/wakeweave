// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fixtureCredential = 'offline-http-fixture-only-9876';

function completion(content) {
  return { choices: [{ message: { content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1 } };
}

function fixtureResponse(url, { reply } = {}) {
  const [scenario, version, endpoint] = url.split('/').slice(1);
  assert.equal(version, 'v1');
  if (reply !== undefined && endpoint === 'chat') return [200, JSON.stringify(completion(reply))];
  if (scenario === 'timeout') return null;
  if (scenario === 'auth') return [401, fixtureCredential];
  if (scenario === 'busy') return [429, fixtureCredential];
  if (scenario === 'broken') return [200, '{' + fixtureCredential];
  if (scenario === 'fallback' || scenario === 'empty') return endpoint === 'models'
    ? scenario === 'empty' ? [200, '{"data":[]}'] : [404, fixtureCredential]
    : [200, JSON.stringify({ choices: [{ message: { content: 'x' } }] })];
  return [200, JSON.stringify({ data: [{ id: 'model-one' }, { id: 'model-two' }, { id: 'model-one' }] })];
}

module.exports = { completion, fixtureResponse, fixtureCredential };

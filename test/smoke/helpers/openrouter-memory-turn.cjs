// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
require('../../../apps/shared/install-agent-deploy-profile.js');
require('../../../apps/shared/install-agent-persona-pack.js');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { OpenRouterClient } = require('../../../apps/engine/composition/openrouter-client.js');

function newSyntheticMemoryClient(dir, overrides) {
  const personaPath = path.join(dir, 'persona.md');
  fs.writeFileSync(personaPath, 'SYNTHETIC TEST PERSONA');
  return new OpenRouterClient({
    apiKey: 'synthetic', hubBase: null, personaPath,
    historyFile: path.join(dir, 'history.json'), circuitFile: path.join(dir, 'circuit.json'),
    log: () => {}, toolPolicy: {}, searchCodeCwd: null, ...overrides,
  });
}

async function captureOfferedTools(client, trustZone) {
  let offered;
  const previous = client._runToolLoop;
  const stop = new Error('stop at the synthetic model boundary');
  client._runToolLoop = async (messages, _onContent, activeTools) => {
    offered = { messages, activeTools };
    throw stop;
  };
  try {
    await assert.rejects(client.ask([{ type: 'text', text: '合成请求' }], null, {
      source: 'telegram', trustZone, chatId: '-315', senderId: '777', causalIds: ['fixture-no-delivery'],
    }), error => error === stop);
    return offered;
  } finally { client._runToolLoop = previous; }
}

module.exports = { newSyntheticMemoryClient, captureOfferedTools };

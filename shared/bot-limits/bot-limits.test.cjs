// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cast = require('../test-fixtures/fictional-cast.cjs');
const { createBotLimits } = require('./bot-limits.cjs');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-limits-'));
const file = path.join(dir, 'bot-limits.json');
const write = data => { fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data)); const t = new Date(Date.now() + Math.random() * 1e6); fs.utimesSync(file, t, t); };
const table = { version: 1, familyDefault: 2, people: {
  [cast.agentBridge]: { groups: { '-1': 6, '-2': 0 } },
  [cast.guestBridge]: { default: 3, groups: { '-1': 5 } },
} };

test('cell → person default → family default; 0 means unlimited', () => {
  write(table);
  const agentLimits = createBotLimits({ person: cast.agentBridge, file });
  assert.deepEqual(agentLimits.limitFor('-1'), { limit: 6, source: 'group' });
  assert.deepEqual(agentLimits.limitFor(-2), { limit: Infinity, source: 'group' });
  assert.deepEqual(agentLimits.limitFor('-9'), { limit: 2, source: 'family_default' });
  const guestLimits = createBotLimits({ person: cast.guestBridge, file });
  assert.deepEqual(guestLimits.limitFor('-1'), { limit: 5, source: 'group' });
  assert.deepEqual(guestLimits.limitFor('-9'), { limit: 3, source: 'person_default' });
  assert.deepEqual(createBotLimits({ person: cast.digestBridge, file }).limitFor('-1'), { limit: 2, source: 'family_default' });
});

test('missing, broken or invalid tables return null so the bridge keeps its old config', () => {
  const logs = [];
  const missing = createBotLimits({ person: cast.agentBridge, file: path.join(dir, 'nope.json'), log: line => logs.push(line) });
  assert.equal(missing.limitFor('-1'), null); assert.equal(missing.limitFor('-1'), null);
  assert.equal(logs.length, 1, 'same problem logged once');
  write('{broken');
  assert.equal(createBotLimits({ person: cast.agentBridge, file }).limitFor('-1'), null);
  write({ version: 2, people: {} });
  assert.equal(createBotLimits({ person: cast.agentBridge, file }).limitFor('-1'), null);
  write({ ...table, people: { [cast.agentBridge]: { groups: { '-1': -3 } } } });
  assert.equal(createBotLimits({ person: cast.agentBridge, file }).limitFor('-1'), null);
  write({ version: 1, people: {} });
  assert.equal(createBotLimits({ person: cast.agentBridge, file }).limitFor('-1'), null, 'no family default → old path');
});

test('edits are picked up without restart', () => {
  write(table);
  const agentLimits = createBotLimits({ person: cast.agentBridge, file });
  assert.equal(agentLimits.limitFor('-1').limit, 6);
  write({ ...table, people: { [cast.agentBridge]: { groups: { '-1': 4 } } } });
  assert.equal(agentLimits.limitFor('-1').limit, 4);
});

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

module.exports = function chainSettingsContract(createChainSettings) {
  test('三链契约：保留次序、引用、校验和 CAS', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chain-contract-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, 'config.json'), '{}\n');
    const stations = [
      { id: 'first', source: 'library', status: 'ok', models: ['model-a', 'model-b'] },
      { id: 'backup', source: 'library', status: 'ok', models: [] },
      { id: 'failed', source: 'library', status: 'failed', models: [] },
    ];
    const library = { list: () => ({ revision: 1, stations }) };
    const chains = createChainSettings({ root, library });
    const { revision } = await chains.get();
    const first = { station: 'first', model: 'model-a' };
    const backup = { station: 'backup', model: 'custom-model' };
    const input = {
      expectedRevision: revision, main: [first, backup, { ...first, model: 'model-b' }],
      group: { primary: first, fallback: [backup], slowTimeoutMs: 9100 },
      background: [backup],
    };
    const saved = await chains.set(input);
    assert(saved.revision > revision);
    assert.deepEqual(await chains.get(), {
      revision: saved.revision, main: input.main, group: input.group, background: input.background,
    });
    assert.deepEqual(await chains.usedBy('backup'), ['main', 'group', 'background']);
    assert.deepEqual(await chains.usedBy('failed'), []);
    await assert.rejects(async () => chains.set(input), { code: 'conflict' });
    for (const patch of [
      { main: [] },
      { main: Array(9).fill(first) },
      { main: [first, first] },
      { main: [{ station: 'failed', model: 'model-z' }] },
      { background: [{ station: 'missing', model: 'model-z' }] },
      { main: [{ ...first, model: 'model-z' }] },
      { group: { ...input.group, fallback: [first] } },
    ]) {
      await assert.rejects(async () => chains.set({ ...input, expectedRevision: saved.revision, ...patch }),
        (error) => error.code === 'invalid' && typeof error.field === 'string' && typeof error.reason === 'string');
      assert.equal((await chains.get()).revision, saved.revision);
    }
  });
};

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SemanticMemoryStore } = require('../../../../memory/semantic/semantic-memory-store.js');

const clock = () => '2030-01-01T00:00:00.000Z';

test('projection period lookups keep unrelated journals cold; offsets rebuild correctly after reopen', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'semantic-view-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new SemanticMemoryStore({ directory, clock });
  store.initialize();
  store.appendProjections([
    { projectionId: 'a', projectionType: 'day', period: { key: '2030-01-01' }, fixture: '第一条' },
    { projectionId: 'b', projectionType: 'day', period: { key: '2030-01-02' }, fixture: 'two' },
  ]);
  const scanned = [];
  const reader = new SemanticMemoryStore({
    directory, clock, testHooks: { onJournalFullScan: ({ filePath }) => scanned.push(path.basename(filePath)) },
  });
  const results = reader.projectionsForPeriod('2030-01-02');
  assert.deepEqual(results.map(r => [r.projectionId, r.fixture]), [['b', 'two']]);
  assert.equal(scanned.length, 0);
  assert.equal(reader._journalIndexes.has(reader.paths.projections), false);
  assert.equal(reader.projection('a').fixture, '第一条');
  assert.ok(!scanned.includes('projections.jsonl'));
});

test('cursor never leads a journal after a failed commit and a synthetic retry is idempotent', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'semantic-commit-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new SemanticMemoryStore({ directory, clock,
    testHooks: { beforeCursorCommit() { throw new Error('test interruption'); } },
  });
  store.initialize();
  const packet = { transactionId: 'tx1', packetId: 'p1', packetManifest: { packetId: 'p1' },
    claims: [{ claimId: 'c1', content: '合成证据' }] };
  assert.throws(() => store.commitPacket(packet), /test interruption/);
  const pre = fs.readFileSync(store.paths.claims);
  assert.equal(store.cursor().transactionId, null);
  assert.equal(fs.existsSync(store.paths.lock), false);
  const retry = new SemanticMemoryStore({ directory, clock });
  assert.equal(retry.commitPacket(packet).appended.claims, 0);
  assert.equal(retry.commitPacket(packet).replayed, true);
  assert.deepEqual(fs.readFileSync(retry.paths.claims), pre);
  assert.equal(retry.cursor().transactionId, packet.transactionId);
  assert.equal(retry.manifest().recordCounts.claims, 1);
});

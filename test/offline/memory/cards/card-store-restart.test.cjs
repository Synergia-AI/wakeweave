// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { EventCardStore } = require('../../../../memory/cards/event/event-card-store.js');
const { MemoryCardStore, readJsonl } = require('../../../../memory/cards/period/memory-card-store.js');

function directory(t) {
  const target = fs.mkdtempSync(path.join(tmpdir(), 'card-store-restart-'));
  t.after(() => fs.rmSync(target, { recursive: true, force: true }));
  return target;
}

function runInChild(modulePath, target, script, status) {
  const result = spawnSync(process.execPath, ['-e', script, modulePath, target], {
    encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr);
  return result.stdout;
}

test('Hub candidate restart completes a real interrupted intent exactly once', (t) => {
  const root = directory(t);
  runInChild(require.resolve('../../../../memory/cards/period/memory-card-store.js'), root, `
    const { MemoryCardStore } = require(process.argv[1]);
    const store = new MemoryCardStore({ directory: process.argv[2] });
    const input = {
      cardType: 'day',
      period: { key: '2026-01-01', startAt: '2026-01-01T00:00:00Z', endAt: '2026-01-02T00:00:00Z' },
      sourceIds: ['fixture:z', 'fixture:a', 'fixture:a'], policy: 'lossless',
      content: 'Synthetic card body, persisted before candidate review.',
    };
    store.beginHubCandidateIntent(input);
    store.appendCard(input);
    process.exit(87);
  `, 87);

  const reopened = new MemoryCardStore({ directory: root });
  const cardsBefore = fs.readFileSync(reopened.cardsFile);
  const intentBefore = fs.readFileSync(reopened.hubCandidateIntentsFile);
  const [card] = readJsonl(reopened.cardsFile);
  assert.equal(fs.existsSync(reopened.hubCandidatesFile), false);
  assert.equal(reopened.recoverPendingHubCandidates(), 1);
  const [candidate] = readJsonl(reopened.hubCandidatesFile);
  assert.equal(candidate.cardId, card.id);
  assert.equal(candidate.content, card.content);
  assert.deepEqual(candidate.sourceIds, ['fixture:a', 'fixture:z']);
  assert.equal(candidate.reviewStatus, 'candidate');
  const [pending, done] = readJsonl(reopened.hubCandidateIntentsFile);
  assert.deepEqual(done, { type: 'hub-candidate-intent-done', id: pending.id });
  assert.deepEqual(fs.readFileSync(reopened.cardsFile), cardsBefore);
  assert.ok(fs.readFileSync(reopened.hubCandidateIntentsFile).subarray(0, intentBefore.length).equals(intentBefore));

  const queueBefore = fs.readFileSync(reopened.hubCandidatesFile);
  const doneBefore = fs.readFileSync(reopened.hubCandidateIntentsFile);
  const count = runInChild(require.resolve('../../../../memory/cards/period/memory-card-store.js'), root, `
    const { MemoryCardStore } = require(process.argv[1]);
    const store = new MemoryCardStore({ directory: process.argv[2] });
    console.log(store.recoverPendingHubCandidates());
  `, 0);
  assert.equal(count.trim(), '0');
  assert.deepEqual(fs.readFileSync(reopened.hubCandidatesFile), queueBefore);
  assert.deepEqual(fs.readFileSync(reopened.hubCandidateIntentsFile), doneBefore);
});

test('event attempt history and view survive real restart and reset without reusing an attempt', (t) => {
  const root = directory(t);
  const calls = runInChild(require.resolve('../../../../memory/cards/event/event-card-store.js'), root, `
    const { EventCardStore } = require(process.argv[1]);
    const store = new EventCardStore({ directory: process.argv[2], now: () => 1767312000000 });
    const first = store.beginEventAttempt('2026-01-01', 'EVT-fixture', '2026-01-02');
    store.finishEventAttempt(first, false, false);
    const second = store.beginEventAttempt('2026-01-01', 'EVT-fixture', '2026-01-02');
    store.finishEventAttempt(second, false, true);
    console.log(second.attemptId);
  `, 0);
  const store = new EventCardStore({ directory: root, now: () => 1767312060000 });
  const oldIndex = fs.readFileSync(store.indexFile);
  const issuesFile = path.join(root, '事件卡待办.md');
  const [issue] = store.pendingEventIssues();
  assert.equal(issue.attemptId, calls.trim());
  assert.match(fs.readFileSync(issuesFile, 'utf8'), /EVT-fixture/);
  assert.equal(store.beginEventAttempt('2026-01-01', 'EVT-fixture', '2026-01-02'), null);
  assert.deepEqual(fs.readFileSync(store.indexFile), oldIndex);

  store.resetEventAttempts('2026-01-01', 'EVT-fixture', 'fixture reset');
  assert.deepEqual(store.pendingEventIssues(), []);
  assert.doesNotMatch(fs.readFileSync(issuesFile, 'utf8'), /EVT-fixture/);
  const updated = store.beginEventAttempt('2026-01-01', 'EVT-fixture', '2026-01-02');
  assert.equal(updated.number, 1);
  assert.notEqual(updated.attemptId, store.revisions()[0].attemptId);
  assert.ok(fs.readFileSync(store.indexFile).subarray(0, oldIndex.length).equals(oldIndex));
});

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createProviderAttemptTimeline, noteProviderDecision, withoutBlockedText } = require('../../../../core/turn/provider-turn-timeline.js');

test('attempt timeline observes live routing without saving URL, body or credentials', () => {
  const url = 'https://fixture.invalid/v1/chat/completions';
  let routing = { providers: [{ name: 'main', url, model: 'model-primary' }] };
  const timeline = createProviderAttemptTimeline(() => routing);
  const recorder = timeline.scope({ usagePurpose: 'chat', toolIteration: 2 }, 'candidate');
  const first = recorder.recordProviderTransport({ phase: 'start', url, model: 'model-primary', body: 'fixture-secret' });
  routing = {
    ...routing,
    providerRegistry: new Map([['helper', { url, model: 'shared', foldModel: 'fold', name: 'helper', stationKey: 'regulated' }]]),
  };
  const next = recorder.recordProviderTransport({ phase: 'start', url, model: 'fold' });
  recorder.recordProviderTransport({ phase: 'end', attemptId: next, httpStatus: 200, elapsedMs: 6, outcome: 'body_received' });
  recorder.recordProviderTransport({ phase: 'result', attemptId: next, elapsedMs: 21, outcome: 'accepted', finishReason: 'stop', usagePresent: true });
  assert.notEqual(first, next);
  const replay = timeline.snapshot();
  assert.deepEqual(replay.attempts.map(row => [row.provider, row.station, row.model, row.toolIteration]), [
    ['main', 'main', 'model-primary', 2], ['helper', 'regulated', 'fold', 2],
  ]);
  const accepted = replay.attempts[1];
  assert.deepEqual([accepted.headersElapsedMs, accepted.elapsedMs, accepted.outcome, accepted.usagePresent], [6, 21, 'accepted', true]);
  for (const row of replay.attempts) {
    assert.ok(!Object.hasOwn(row, 'url') && !Object.hasOwn(row, 'body') && !Object.hasOwn(row, 'headers'));
  }
});

test('attempt and decision limits retain the earliest observations and sanitize only the outward snapshot', () => {
  const timeline = createProviderAttemptTimeline(() => ({}));
  const recorder = timeline.scope(null, null);
  for (let i = 0; i < 131; i++) {
    const id = recorder.recordProviderTransport({ phase: 'start' });
    assert.equal(id, `provider-attempt:${i + 1}`);
    recorder.recordProviderTransport({ phase: 'end', attemptId: id, outcome: 'transport_error' });
  }
  for (let i = 0; i < 65; i++) noteProviderDecision({ providerAttemptTimeline: timeline }, 'fixture', { text: 'private marker', index: i });
  assert.doesNotThrow(() => noteProviderDecision({ providerAttemptTimeline: { note() { throw Error('observer'); } } }, 'fixture'));
  const privateSnapshot = timeline.snapshot();
  const publicSnapshot = withoutBlockedText(privateSnapshot);
  assert.deepEqual([privateSnapshot.attemptCount, privateSnapshot.droppedAttemptCount, privateSnapshot.notes.length], [128, 3, 64]);
  assert.deepEqual([publicSnapshot.notes[0].index, publicSnapshot.notes.at(-1).index, publicSnapshot.notes.at(-1).afterSequence], [0, 63, 128]);
  assert.ok(publicSnapshot.notes.every(row => !Object.hasOwn(row, 'text')));
  assert.equal(privateSnapshot.notes[0].text, 'private marker');
});

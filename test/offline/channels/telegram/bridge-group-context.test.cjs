// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createGroupContext } = require('../../../../channels/telegram/group/bridge-group-context.cjs');

const create = storage => createGroupContext({
  directory: '/fixture', readState: path => storage[path],
  writeState: (path, value) => { storage[path] = value; },
});
const put = (context, n) => context.rememberGroupPassive('room', { msgId: n, sender: 'fixture', text: 'message ' + n, ts: '02:00' });

test('shown is tentative, only acknowledged items stay hidden after rollback and restart', () => {
  const files = {};
  const room = create(files);
  [1, 2, 3, 3].forEach(n => put(room, n));
  assert.equal(room.deltaGroupContext('room').match(/message 3/g).length, 1);
  room.advanceGroupContextCursor('room', 3);
  assert.equal(room.deltaGroupContext('room'), '');
  room.confirmGroupContextCursor('room', [{ messageId: 1 }]);
  room.rollbackGroupContextCursor('room', 'fixture');
  room.close();
  const restarted = create(files);
  const delta = restarted.deltaGroupContext('room');
  assert.doesNotMatch(delta, /message 1/);
  assert.match(delta, /message 2[\s\S]*message 3/);
  assert.deepEqual(JSON.parse(files['/fixture/group-context-cursors.json']), { room: { shown: 1, confirmed: 1 } });
});

test('a full ring keeps 120 original entries, cold-start context shows only the latest 15', () => {
  const files = {};
  const room = create(files);
  for (let n = 1; n <= 140; n++) put(room, n);
  room.flushPassiveHistory();
  const snapshot = JSON.parse(files['/fixture/group-passive-history.json']).room;
  assert.equal(snapshot.length, 120); assert.equal(snapshot[0].msgId, 21);
  assert.equal(room.deltaGroupContext('room').match(/message /g).length, 15);
  room.close();
});

test('legacy cursor numbers load as equal shown and confirmed positions', () => {
  const room = create({ '/fixture/group-context-cursors.json': '{"room":8}' });
  put(room, 8); put(room, 9);
  room.advanceGroupContextCursor('room', 9);
  room.rollbackGroupContextCursor('room', 'fixture');
  assert.doesNotMatch(room.deltaGroupContext('room'), /message 8/);
  assert.match(room.deltaGroupContext('room'), /message 9/);
  room.close();
});

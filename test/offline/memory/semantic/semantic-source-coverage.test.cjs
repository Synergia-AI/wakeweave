// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { sourceCoverageForQueue } = require('../../../../memory/semantic/semantic-source-identity.js');

test('historical coverage includes every matching source, not just the first alias', () => {
  const msg = (id, time = 0, extra = {}) => ({
    messageId: id, sentAt: new Date(100_000 + time).toISOString(), senderEntityId: 'A',
    conversationId: 'room', channel: 'test', chatId: 1, textSha256: 'hash-A', ...extra,
  });
  const entry = (packetId, message, status = 'completed') => ({
    packetId, status, packet: { rawMessages: [message] },
  });
  const records = [
    entry('b', msg('assistant:short')), entry('a', msg('transcript:assistant:long', 2000)),
    entry('c', msg('transcript:assistant:other', -2000), 'needs_human_review'),
    entry('late', msg('transcript:assistant:long', 2001)),
    entry('wrong-sender', msg('transcript:assistant:long', 0, { senderEntityId: 'B' })),
    entry('other-room', msg('assistant:short', 0, { chatId: 2 })),
    entry('cancelled', msg('assistant:short'), 'cancelled'),
    entry('number', msg(33, 0, { textSha256: null, text: 'original' })),
  ];
  const inspect = sourceCoverageForQueue(records);
  assert.deepEqual(inspect({rawMessages: [msg('assistant:short'), msg('unknown')]}), {
    status: 'partial', totalMessages: 2, coveredMessages: 1, coveringPacketIds: ['a', 'b', 'c'],
  });
  assert.deepEqual(inspect({rawMessages: [msg('33', 0, { chatId: '1', textSha256: '', text: 'original' })]}), {
    status: 'full', totalMessages: 1, coveredMessages: 1, coveringPacketIds: ['number'],
  });
  assert.deepEqual(inspect({rawMessages: []}), {
    status: 'none', totalMessages: 0, coveredMessages: 0, coveringPacketIds: [],
  });
});

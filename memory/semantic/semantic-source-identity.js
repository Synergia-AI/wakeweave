// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { hash } = require('node:crypto');
const { sha256Text } = require('./semantic-memory-validators.js');

function rawMessageSourceEquivalent(left, right) {
  const leftId = String(left?.messageId || '');
  const rightId = String(right?.messageId || '');
  if (leftId && leftId === rightId) {
    return sameRawMessageScope(left, right) && rawMessageTextHash(left) === rawMessageTextHash(right);
  }

  const aliasPair = (
    (leftId.startsWith('assistant:') && rightId.startsWith('transcript:assistant:'))
    || (rightId.startsWith('assistant:') && leftId.startsWith('transcript:assistant:'))
  );
  if (!aliasPair) return false;
  if (
    !String(left?.senderEntityId || '')
    || String(left?.senderEntityId || '') !== String(right?.senderEntityId || '')
    || String(left?.conversationId || '') !== String(right?.conversationId || '')
    || String(left?.channel || '') !== String(right?.channel || '')
    || String(left?.chatId || '') !== String(right?.chatId || '')
    || !left?.textSha256
    || String(left.textSha256) !== String(right?.textSha256 || '')
  ) {
    return false;
  }
  const leftAt = Date.parse(left?.sentAt || '');
  const rightAt = Date.parse(right?.sentAt || '');
  return Number.isFinite(leftAt)
    && Number.isFinite(rightAt)
    && Math.abs(leftAt - rightAt) <= 2_000;
}

function sameRawMessageScope(left, right) {
  return String(left?.conversationId || '') === String(right?.conversationId || '')
    && String(left?.channel || '') === String(right?.channel || '')
    && String(left?.chatId || '') === String(right?.chatId || '');
}

function rawMessageTextHash(message) {
  return String(message?.textSha256 || sha256Text(String(message?.text || '')));
}

function rawMessageIdConflict(left, right) {
  return Boolean(left?.messageId && String(left.messageId) === String(right?.messageId || ''))
    && sameRawMessageScope(left, right)
    && rawMessageTextHash(left) !== rawMessageTextHash(right);
}

function scopedSourceId(message) {
  return JSON.stringify([
    message?.conversationId || '', message?.channel || '', message?.chatId || '',
    message?.messageId || '',
  ]);
}

function scopedAssistantAlias(message) {
  const id = String(message?.messageId || '');
  const canonicalId = id.startsWith('transcript:assistant:')
    ? id.slice('transcript:'.length)
    : id.startsWith('assistant:') ? id : null;
  if (!canonicalId) return null;
  return JSON.stringify([
    message?.conversationId || '', message?.channel || '', message?.chatId || '',
    canonicalId, message?.senderEntityId || '', rawMessageTextHash(message),
  ]);
}

const COVERING_STATUSES = new Set([
  'pending', 'retry', 'partial_review_pending', 'needs_human_review', 'completed',
]);

function aliasKind(id) {
  if (id.startsWith('assistant:')) return 'assistant';
  if (id.startsWith('transcript:assistant:')) return 'transcript';
  return null;
}

// 来源键只做粗筛：同源或冲突的两条消息一定有共同的键，有共同的键不代表同源。
// 每条消息一个编号键，助手消息另加「写法＋正文摘要」键。定长拼成一个字符串，十几万条也只占几兆。
const SOURCE_KEY_LENGTH = 11;
const sourceKey = value => hash('sha256', value, 'base64').slice(0, SOURCE_KEY_LENGTH);

function storedSourceKeys(messages) {
  const keys = [];
  for (const message of messages || []) {
    const id = String(message?.messageId || '');
    if (!id) continue;
    keys.push(sourceKey('id:' + id));
    const kind = aliasKind(id);
    if (kind && message.textSha256) keys.push(sourceKey(kind + ':' + String(message.textSha256)));
  }
  return keys.join('');
}

// 查的一方：自己的编号，以及另一种写法下相同的正文。换写法算同源时正文摘要必须相同，不用再按编号找。
function wantedSourceKeys(messages) {
  const wanted = new Set();
  for (const message of messages || []) {
    const id = String(message?.messageId || '');
    if (!id) continue;
    wanted.add(sourceKey('id:' + id));
    const kind = aliasKind(id);
    if (kind && message.textSha256) {
      wanted.add(sourceKey((kind === 'transcript' ? 'assistant:' : 'transcript:') + String(message.textSha256)));
    }
  }
  return wanted;
}

function matchesSourceKeys(stored, wanted) {
  for (let at = 0; at < stored.length; at += SOURCE_KEY_LENGTH) {
    if (wanted.has(stored.slice(at, at + SOURCE_KEY_LENGTH))) return true;
  }
  return false;
}

// One queue snapshot per batch. Alias suffixes can differ; never use the
// canonical message ID as an alias key. The evidence comparator decides.
function sourceCoverageForQueue(records) {
  let index;
  function buildIndex() {
    const keys = new Map();
    function add(key, entry) {
      const bucket = keys.get(key);
      if (bucket) bucket.push(entry);
      else keys.set(key, [entry]);
    }
    for (const record of records || []) {
      if (!COVERING_STATUSES.has(String(record?.status || ''))) continue;
      for (const message of record.packet?.rawMessages || []) {
        const id = String(message?.messageId || '');
        if (!id) continue;
        const hit = { message, packetId: String(record.packetId) };
        add('id:' + id, hit);
        const kind = aliasKind(id);
        if (kind && message.textSha256) add(kind + ':' + String(message.textSha256), hit);
      }
    }
    return keys;
  }
  return function inspectCoverage(packet) {
    const rawMessages = packet?.rawMessages || [];
    const coveringPacketIds = new Set();
    let coveredMessages = 0;
    for (const message of rawMessages) {
      const id = String(message?.messageId || '');
      if (!id) continue;
      index ??= buildIndex();
      const kind = aliasKind(id);
      const buckets = [index.get('id:' + id)];
      if (kind && message.textSha256) {
        const opposite = kind === 'transcript' ? 'assistant:' : 'transcript:';
        buckets.push(index.get(opposite + String(message.textSha256)));
      }
      let covered = false;
      for (const bucket of buckets) {
        for (const hit of bucket || []) {
          if (!rawMessageSourceEquivalent(message, hit.message)) continue;
          coveringPacketIds.add(hit.packetId);
          covered = true;
        }
      }
      if (covered) coveredMessages += 1;
    }
    return {
      status: coveredMessages === 0
        ? 'none'
        : coveredMessages === rawMessages.length
          ? 'full'
          : 'partial',
      totalMessages: rawMessages.length,
      coveredMessages,
      coveringPacketIds: [...coveringPacketIds].sort(),
    };
  };
}

function analyzePacketSourceCoverage(packet, queueRecords) {
  return sourceCoverageForQueue(queueRecords)(packet);
}

module.exports = { COVERING_STATUSES, storedSourceKeys, wantedSourceKeys, matchesSourceKeys, sourceCoverageForQueue, rawMessageSourceEquivalent, rawMessageIdConflict, scopedSourceId, scopedAssistantAlias, analyzePacketSourceCoverage };

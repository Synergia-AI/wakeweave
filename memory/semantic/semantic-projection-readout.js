// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { stableHash } = require('./semantic-memory-pipeline.js');

function unique(values) {
  return [...new Set((values || []).map(String).filter(Boolean))];
}

function latestBy(records, keyOf) {
  const latest = new Map();
  for (const record of records || []) {
    const key = keyOf(record);
    if (!key) continue;
    const existing = latest.get(key);
    const existingAt = Date.parse(existing?.committedAt || existing?.createdAt || '') || 0;
    const candidateAt = Date.parse(record?.committedAt || record?.createdAt || '') || 0;
    if (!existing || candidateAt >= existingAt) latest.set(key, record);
  }
  return [...latest.values()];
}

function projectionText(projection) {
  const humanContent = String(projection?.humanContent || '').trim();
  if (humanContent) return humanContent;
  return (projection?.sentences || [])
    .filter((sentence) => sentence.verificationStatus === 'supported')
    .map((sentence) => String(sentence.text || '').trim())
    .filter(Boolean)
    .join('\n');
}

function semanticSentenceKey(sentence) {
  const claimIds = unique(sentence?.supportClaimIds).sort();
  if (claimIds.length) return `claims:${claimIds.join(',')}`;
  const eventIds = unique(sentence?.supportEventIds).sort();
  return `fallback:${stableHash({
    eventIds,
    text: String(sentence?.text || '').trim(),
  })}`;
}

function uniqueSupportedSentences(projection, seenKeys = new Set()) {
  const humanContent = String(projection?.humanContent || '').trim();
  if (humanContent) {
    const localKeys = new Set();
    return humanContent
      .split(/\n+/u)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((text) => {
        const comparable = text
          .replace(/^[-*+]\s+/u, '')
          .replace(/\s+/gu, ' ')
          .trim();
        const key = `human-text:${stableHash(comparable, 24)}`;
        return { key, text };
      })
      .filter(({ key }) => {
        if (seenKeys.has(key) || localKeys.has(key)) return false;
        localKeys.add(key);
        return true;
      })
      .map(({ key, text }) => ({
        sentence: {
          sentenceId: `sentence:${stableHash({ key, text })}`,
          text,
          supportClaimIds: [],
          supportEventIds: [],
          verificationStatus: 'supported',
          verificationMode: 'human-period-override',
        },
        key,
        text,
      }));
  }
  const uniqueSentences = [];
  const localKeys = new Set();
  for (const sentence of projection?.sentences || []) {
    if (sentence?.verificationStatus !== 'supported') continue;
    const text = String(sentence.text || '').trim();
    if (!text) continue;
    const key = semanticSentenceKey(sentence);
    if (seenKeys.has(key) || localKeys.has(key)) continue;
    localKeys.add(key);
    uniqueSentences.push({ sentence, key, text });
  }
  return uniqueSentences;
}

module.exports = { unique, latestBy, projectionText, uniqueSupportedSentences };

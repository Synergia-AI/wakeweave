// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { sanitizeDerivedMemoryText } = require('./control-plane-boundary.js');
const { sanitizeLegacyGroupSummary } = require('../../channels/telegram/group/group-prompt.js');
const { createHash } = require('node:crypto');
const { summarySource } = require('../../core/history/memory-sources.js');

function renderSummaryFallback(summaryHistory, label, originalIndexes = null) {
  if (!Array.isArray(summaryHistory) || !summaryHistory.length) return '';
  const blocks = summaryHistory.map((entry, index) => {
    const originalIndex = Array.isArray(originalIndexes)
      ? Number(originalIndexes[index])
      : index;
    const number = Number.isInteger(originalIndex) && originalIndex >= 0
      ? originalIndex + 1
      : index + 1;
    return `[第 ${number} 次]\n${sanitizeDerivedMemoryText(sanitizeLegacyGroupSummary(entry?.text))}`;
  });
  return `\n\n【${label}】\n${blocks.join('\n\n')}`;
}

function summaryCoverageOptions(memoryCards) {
  return {
    memoryPolicy: memoryCards?.memoryPolicy || {},
    sanitizeSummary: typeof memoryCards?.sanitizeSummary === 'function'
      ? memoryCards.sanitizeSummary
      : (text) => String(text || '').trim(),
    renderOwnerForContext: typeof memoryCards?.renderOwnerForContext === 'function'
      ? memoryCards.renderOwnerForContext
      : (text) => String(text || ''),
  };
}

function summaryCoverageFingerprint(entry, memoryCards) {
  const options = summaryCoverageOptions(memoryCards);
  // Do not include the array index: summaryHistory is an append-only window,
  // so archiving its oldest entry legitimately shifts every remaining index.
  // The stable identity/time/text tuple still changes for a real correction.
  const canonical = {
    id: entry?.id || null,
    at: entry?.at || null,
    sourceRange: entry?.sourceRange?.startAt && entry?.sourceRange?.endAt
      ? { startAt: entry.sourceRange.startAt, endAt: entry.sourceRange.endAt }
      : null,
    origin: entry?.origin || null,
    text: options.sanitizeSummary(entry?.text || ''),
  };
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

function buildSummaryHistoryCoverage(summaryHistory, memoryCards, archiveMemory) {
  const history = Array.isArray(summaryHistory) ? summaryHistory : [];
  const coveredSourceIds = new Set(
    (Array.isArray(archiveMemory?.manifest?.sourceIds)
      ? archiveMemory.manifest.sourceIds
      : []).map(String),
  );
  const options = summaryCoverageOptions(memoryCards);
  const coveredEntries = [];
  for (const [index, entry] of history.entries()) {
    // Old legacy entries can lack every stable time/id field. The card compiler's
    // fallback clock then cannot be reconstructed reliably in the chat PID, so
    // never claim those entries are covered; the reader will conservatively add them.
    const hasStableIdentity = Boolean(
      entry?.id
      || entry?.at
      || (entry?.sourceRange?.startAt && entry?.sourceRange?.endAt),
    );
    if (!hasStableIdentity) continue;
    const source = summarySource(entry, null, options);
    if (!source || !coveredSourceIds.has(String(source.id))) continue;
    coveredEntries.push({
      index,
      sourceId: String(source.id),
      fingerprint: summaryCoverageFingerprint(entry, memoryCards),
    });
  }
  return {
    schemaVersion: 1,
    historyLength: history.length,
    coveredEntries,
  };
}

function uncoveredSummaryHistory(summaryHistory, snapshot, memoryCards) {
  const history = Array.isArray(summaryHistory) ? summaryHistory : [];
  const coverage = snapshot?.summaryHistoryCoverage;
  if (!coverage || coverage.schemaVersion !== 1 || !Array.isArray(coverage.coveredEntries)) {
    return {
      entries: history,
      indexes: history.map((_, index) => index),
      reason: 'unproven-snapshot',
    };
  }
  const covered = new Map();
  for (const item of coverage.coveredEntries) {
    const index = Number(item?.index);
    if (!Number.isInteger(index) || index < 0 || typeof item?.fingerprint !== 'string') continue;
    covered.set(item.fingerprint, (covered.get(item.fingerprint) || 0) + 1);
  }
  const entries = [];
  const indexes = [];
  for (const [index, entry] of history.entries()) {
    const fingerprint = summaryCoverageFingerprint(entry, memoryCards);
    const count = covered.get(fingerprint) || 0;
    if (count > 0) {
      covered.set(fingerprint, count - 1);
      continue;
    }
    entries.push(entry);
    indexes.push(index);
  }
  return { entries, indexes, reason: 'outside-snapshot-coverage' };
}

module.exports = { renderSummaryFallback, buildSummaryHistoryCoverage, uncoveredSummaryHistory };

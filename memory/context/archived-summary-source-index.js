// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');
const { summarySource } = require('../../core/history/memory-sources.js');

// 只登记已存在的归档来源；不把旧摘要正文重新塞进现役来源或重写卡片。
// 每次编译重读以识别归档替换/更正，分块读取避免整份归档的双份内存峰值。
function archivedSummarySourceIndex(file, options = {}, log = () => {}) {
  if (!file) return { ids: [], issueCount: 0, issues: [] };
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch (error) {
    if (error.code === 'ENOENT') return { ids: [], issueCount: 0, issues: [] };
    throw error;
  }
  const ids = new Set();
  const decoder = new StringDecoder('utf8');
  const buffer = Buffer.alloc(64 * 1024);
  let tail = '';
  let invalid = 0, legacyUndated = 0, lineNumber = 0, issueCount = 0;
  const issues = [];
  const corrected = new Map(), legacyRecords = new Map();
  const issue = (reason, line) => {
    issueCount += 1;
    if (issues.length < 100) issues.push({ line: lineNumber, reason, sha256: createHash('sha256').update(line).digest('hex') });
  };
  const record = (line) => {
    lineNumber += 1;
    if (!line.trim()) return;
    let entry;
    try { entry = JSON.parse(line); } catch (_) { invalid += 1; issue('invalid_json', line); return; }
    // 缺失时间不能借用当前时间制造一个新的“已存在”来源ID。
    if (!entry || typeof entry.text !== 'string' || !entry.text.trim()
      || typeof entry.at !== 'string' || !Number.isFinite(Date.parse(entry.at))) {
      if (entry?.at === null && entry?.roundCount === null && typeof entry?.text === 'string' && entry.text.trim()) {
        legacyUndated += 1; issue('legacy_summary_without_time', line);
        legacyRecords.set(createHash('sha256').update(line).digest('hex'), createHash('sha256').update(entry.text.trim()).digest('hex'));
      } else { invalid += 1; issue('invalid_shape_or_time', line); }
      return;
    }
    const source = summarySource(entry, null, options);
    if (source) {
      ids.add(source.id);
      if (/^[a-f0-9]{64}$/.test(entry.correctionOf?.recordSha256 || '') && entry.restoredTimeEvidence?.kind === 'exact_text_in_dated_fold_log') {
        corrected.set(entry.correctionOf.recordSha256, { id: source.id, textSha256: createHash('sha256').update(entry.text.trim()).digest('hex') });
      }
    }
  };
  try {
    let bytes;
    while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      tail += decoder.write(buffer.subarray(0, bytes));
      let end;
      while ((end = tail.indexOf('\n')) >= 0) {
        record(tail.slice(0, end));
        tail = tail.slice(end + 1);
      }
    }
    tail += decoder.end();
    // writer按整行提交；没换行的尾部可能仍在写，不提前当作归档证据。
    if (tail.trim()) { lineNumber += 1; issue('uncommitted_tail', tail); log('[memory] 摘要归档尾部尚未完整提交，暂不登记该行来源'); }
  } finally { fs.closeSync(fd); }
  if (invalid) log(`[memory] 摘要归档有 ${invalid} 条无效记录，未冒认已知来源`);
  let resolvedLegacyRecords = 0;
  for (const [hash, textHash] of legacyRecords) if (corrected.get(hash)?.textSha256 === textHash) {
    resolvedLegacyRecords += 1;
    const item = issues.find(item => item.sha256 === hash && item.reason === 'legacy_summary_without_time');
    if (item) item.resolvedBySourceId = corrected.get(hash).id;
  }
  if (legacyUndated > resolvedLegacyRecords) log(`[memory] 摘要归档有 ${legacyUndated} 条旧版迁移摘要缺少时间，原文保留；未借当前日期制造来源ID`);
  return { ids: [...ids], issueCount, issues, issuesTruncated: issueCount > issues.length, invalidRecords: invalid, legacyUndatedRecords: legacyUndated, resolvedLegacyRecords, unresolvedLegacyRecords: legacyUndated - resolvedLegacyRecords };
}

function archivedSummarySourceIds(file, options = {}, log = () => {}) {
  return archivedSummarySourceIndex(file, options, log).ids;
}
module.exports = { archivedSummarySourceIds, archivedSummarySourceIndex };

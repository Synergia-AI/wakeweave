// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

// Baoer only finds candidates. Event IDs are checked against the local event
// journal by MemoryCardManager; fold hits only nominate source time ranges.
// Verbatim evidence continues to come exclusively from transcript.jsonl.
const fs = require('node:fs');
const path = require('node:path');
const { parseFoldLogFile } = require('../../core/history/memory-sources.js');

function searchTerms(query) {
  const material = String(query).replace(/^【source=[^\n]*$/gm, '')
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z\b/g, '');
  const quoted = [...material.matchAll(/《([^》]{2,24})》/g)].map((match) => match[1]);
  const chunks = material.match(/[\p{Script=Han}A-Za-z0-9·_-]{3,30}/gu) || [];
  const plain = chunks.flatMap((chunk) => chunk.length <= 10
    ? [chunk]
    : [chunk.slice(0, 8), ...Array.from({ length: Math.min(4, chunk.length - 3) }, (_, i) =>
      chunk.slice(4 + i * 4, 8 + i * 4)).filter((part) => part.length >= 3)]);
  return [...new Set([...quoted, ...plain].map((part) => part.trim()).filter((part) =>
    part.length >= 3 && !/^(source|startAt|endAt|summary|telegram|memory)$/i.test(part)))].slice(0, 18);
}

function escapedPattern(terms) {
  return terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
}

function hitLocations(text, expectedPrefix) {
  const hits = [];
  let file = null;
  for (const line of String(text).split('\n')) {
    if (line.startsWith(expectedPrefix) && line.endsWith('.md')) {
      file = line;
      continue;
    }
    const hit = line.match(/^\s+(\d+):\s/);
    if (file && hit) hits.push({ file, line: Number(hit[1]) });
  }
  return hits;
}

function foldSpanAt(foldLogDir, file, hitLine, memoryPolicy) {
  const filename = file.slice('fold-logs/'.length);
  if (!/^\d{4}-\d{2}-\d{2}\.md$/.test(filename)) return null;
  const fullPath = path.join(foldLogDir, filename);
  const lines = fs.readFileSync(fullPath, 'utf8').split('\n');
  const headers = [];
  for (let i = 0; i < lines.length; i += 1) {
    // 段头现在可能带「· 站点:模型 · source_range=…」后缀（与
    // memory-sources.js 切段的头一致），也要数进来，否则下标和 parseFoldLogFile 对不上。
    if (/^## \d{2}:\d{2}:\d{2}（.+）· 折叠 \d+ 轮(?:[ \t]+·[^\r\n]*)?\s*$/.test(lines[i])) headers.push(i + 1);
  }
  const section = headers.filter((number) => number <= hitLine).length - 1;
  if (section < 0) return null;
  const source = parseFoldLogFile(fullPath, { memoryPolicy })[section];
  if (!source?.startAt || !source?.endAt) return null;
  return { startAt: source.startAt, endAt: source.endAt };
}

function createEventHistorySearch({ baoerSearch, foldLogDir, memoryPolicy, log = () => {} }) {
  if (!baoerSearch || !foldLogDir) throw new Error('事件历史搜索缺少 Baoer 或 foldLogDir');
  return async ({ phase, query }) => {
    const terms = searchTerms(query);
    if (!terms.length) return { eventIds: [], spans: [] };
    const pattern = escapedPattern(terms);
    const result = { eventIds: [], spans: [] };
    const eventSearch = await baoerSearch.search({ mode: 'matches', pattern,
      path: 'memory-cards/事件卡', scope: 'strict', limit: 100 });
    if (eventSearch.isError) throw new Error('Baoer 事件卡搜索失败');
    result.eventIds = [...new Set(hitLocations(eventSearch.text, 'memory-cards/事件卡/')
      .map(({ file }) => path.basename(file, '.md')))].slice(0, 30);
    const foldSearch = await baoerSearch.search({ mode: 'matches', pattern,
      path: 'fold-logs', scope: 'strict', limit: 100 });
    if (foldSearch.isError) throw new Error('Baoer 折叠日志搜索失败');
    const spans = new Map();
    for (const hit of hitLocations(foldSearch.text, 'fold-logs/')) {
      try {
        const span = foldSpanAt(foldLogDir, hit.file, hit.line, memoryPolicy);
        if (span) spans.set(`${span.startAt}/${span.endAt}`, span);
      } catch (error) {
        log(`[memory] 无法将折叠命中映射到来源范围：${diagnosticError(error)}`);
      }
    }
    result.spans = [...spans.values()].slice(0, 20);
    return result;
  };
}

module.exports = { createEventHistorySearch, hitLocations, searchTerms };

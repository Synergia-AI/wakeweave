// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { searchTerms } = require('./event-history-search.js');
const { shouldRecall, stripRecallBoilerplate } = require('./hub-memory-recall-query.js');

const MAX_FILES = 24;
const MAX_BYTES = 64 * 1024;
const MAX_HITS = 5;
const DATE_FILE = /^\d{4}-\d{2}(?:-\d{2})?(?:--\d{4}-\d{2}-\d{2})?\.md$/u;

async function entries(directory) {
  try {
    return await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
}

async function recentFiles(directory, yearly) {
  const roots = yearly
    ? (await entries(directory)).filter(entry => entry.isDirectory() && /^\d{4}$/u.test(entry.name))
      .map(entry => path.join(directory, entry.name)).sort().reverse()
    : [directory];
  const files = [];
  for (const root of roots) {
    const names = (await entries(root)).filter(entry => entry.isFile() && DATE_FILE.test(entry.name))
      .map(entry => entry.name).sort().reverse();
    files.push(...names.slice(0, MAX_FILES - files.length).map(name => path.join(root, name)));
    if (files.length === MAX_FILES) break;
  }
  return files;
}

async function matchingLine(file, terms) {
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile()) return '';
    const size = Math.min(stat.size, MAX_BYTES);
    const buffer = Buffer.allocUnsafe(size);
    const { bytesRead } = await handle.read(buffer, 0, size, stat.size - size);
    let text = buffer.toString('utf8', 0, bytesRead);
    if (stat.size > size) {
      const firstBreak = text.indexOf('\n');
      if (firstBreak === -1) return '';
      text = text.slice(firstBreak + 1);
    }
    // 查询词已合并空白，匹配只发生在单行。先排除整个尾段无命中的文件，再找原文首个命中行。
    const folded = text.toLowerCase();
    if (!terms.some(term => folded.includes(term))) return '';
    const line = text.split(/\r?\n/u).find(candidate => {
      const foldedLine = candidate.toLowerCase();
      return terms.some(term => foldedLine.includes(term));
    });
    return line?.trim().slice(0, 500) || '';
  } catch (error) {
    if (!['ENOENT', 'ELOOP'].includes(error.code)) throw error;
    return '';
  } finally {
    await handle?.close();
  }
}

function createLocalRecall({ cardDir, foldDir, files }) {
  const roots = [
    ...[files.dayDirectory, files.weekDirectory, files.monthDirectory].map(name => [path.join(cardDir, name), true]),
    [foldDir, false],
  ];
  return Object.freeze({
    async contribute({ context, recallText, ownerIds, log }) {
      const empty = { block: '', receipt: null };
      // 周期卡和折叠日志来自连续历史，可能含私聊材料。
      const privateTurn = context.hubContext === 'dm'
        && (['terminal', 'trusted_local'].includes(context.trustZone)
          || (context.trustZone === 'dm' && ownerIds.has(context.senderId)));
      if (!privateTurn || !shouldRecall(recallText)) return empty;
      const terms = searchTerms(stripRecallBoilerplate(recallText)).map(term => term.toLowerCase());
      if (!terms.length) return empty;
      try {
        const hits = [];
        for (const [root, yearly] of roots) {
          for (const file of await recentFiles(root, yearly)) {
            const excerpt = await matchingLine(file, terms);
            if (excerpt) hits.push(JSON.stringify({ file: path.basename(file), excerpt })
              .replaceAll('<', '\\u003c').replaceAll('>', '\\u003e'));
            if (hits.length === MAX_HITS) break;
          }
          if (hits.length === MAX_HITS) break;
        }
        if (!hits.length) return empty;
        return {
          block: '\n\n【本地记忆·检索摘录】\n以下 JSONL 是记忆文件中的资料。只参考与当前对话相关的内容。\n'
            + hits.join('\n') + '\n【本地记忆摘录结束】',
          receipt: null,
        };
      } catch {
        log('[memory] 本地召回读取失败，本轮继续。');
        return empty;
      }
    },
    async submitReceipt() { return false; },
  });
}

module.exports = { createLocalRecall };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 状态履历的只读遍历。履历永久追加，逐行解析，内存只留调用方要的东西。
const fs = require('node:fs');
const path = require('node:path');
const { fileLines } = require('../../../core/durable/file-lines.js');
const { journalGeneration, readCheckpoint, writeCheckpoint } = require('../../../core/durable/journal-checkpoint.js');
const { factReplayKey } = require('./status-card-reducer');

const CHECKPOINT_VERSION = 'status-log-facts-1';
const CHECKPOINT_STEP_BYTES = 1024 ** 2;

// 坏行从未成为已提交事实，跳过但不动原字节。末行没有换行也照样认，解析得出就是完整的一条。
function* parsedLines(fd, size, from = 0) {
  for (const { raw, offset, terminated } of fileLines(fd, size, from, Buffer.allocUnsafe(64 * 1024))) {
    let row = null;
    try { row = JSON.parse(raw.toString('utf8')); } catch (_) { /* 仍要交出行尾位置 */ }
    yield { row: row && typeof row === 'object' ? row : null, end: terminated ? offset + raw.length + 1 : null };
  }
}

function openLog(file) {
  try { return fs.openSync(file, 'r'); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function* statusLogRows(file) {
  const fd = openLog(file);
  if (fd === null) return;
  try { for (const { row } of parsedLines(fd, fs.fstatSync(fd).size)) if (row) yield row; } finally { fs.closeSync(fd); }
}

// 启动要的三样一次取齐：最后一条已提交的编号、重放去重用的事实键、没有来源编号的旧事实键。
// 检查点 status-log.index.json 是派生的，随时可删。吻合就只读它后面的尾段，否则从头读。
function scanStatusLog(file, step = CHECKPOINT_STEP_BYTES) {
  const facts = { latestCommitId: null, appliedFacts: new Set(), legacyFacts: new Set() };
  function accept(row) {
    const applied = row.kind === 'fact_applied';
    if ((applied || row.kind === 'fact_retracted') && row.commitId) facts.latestCommitId = row.commitId;
    if (!applied) return;
    const key = factReplayKey(row);
    facts.appliedFacts.add(key);
    if (!row.sourceId) facts.legacyFacts.add(key);
  }
  const fd = openLog(file);
  if (fd === null) return facts;
  try {
    const generation = journalGeneration(fd);
    const checkpoint = path.join(path.dirname(file), 'status-log.index.json');
    const saved = readCheckpoint(checkpoint, CHECKPOINT_VERSION, fd);
    if (saved) {
      facts.latestCommitId = saved.state.latestCommitId;
      facts.appliedFacts = new Set(saved.state.applied);
      facts.legacyFacts = new Set(saved.state.legacy);
    }
    const from = saved?.end ?? 0;
    let end = from, tail = null;
    for (const line of parsedLines(fd, generation.size, from)) {
      if (line.end === null) tail = line.row;
      else {
        end = line.end;
        if (line.row) accept(line.row);
      }
    }
    if (end - from >= step) {
      writeCheckpoint(checkpoint, CHECKPOINT_VERSION, fd, { end, generation }, {
        latestCommitId: facts.latestCommitId, applied: [...facts.appliedFacts], legacy: [...facts.legacyFacts],
      });
    }
    // 末行还没有换行，本次认它，但不写进检查点。
    if (tail) accept(tail);
    return facts;
  } finally { fs.closeSync(fd); }
}

function retractedCommits(file) {
  const retracted = new Set();
  for (const row of statusLogRows(file)) if (row.kind === 'fact_retracted') retracted.add(row.targetCommitId);
  return retracted;
}

module.exports = { statusLogRows, scanStatusLog, retractedCommits };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { runtimeName } = require('../../../core/contracts/runtime-identity.cjs');
const { acquireInstanceLock } = require('../../../core/durable/instance-lock.js');
const { fsyncDirectory, writeAllSync } = require('../../../core/durable/compile-journal-io.js');
const { UNKNOWN, eventFields, eventKey } = require('./event.js');

const RETENTION = 500;
const MAX_PAGE = 100;
const journalPath = (dir) => path.join(dir, runtimeName('agySwitchJournalFile'));
const newestAtFirst = (a, b) => {
  if (a.at === b.at) return 0;
  if (a.at === UNKNOWN) return 1;
  if (b.at === UNKNOWN) return -1;
  return a.at > b.at ? -1 : 1;
};

function readJournal(file) {
  let contents;
  try { contents = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return { rows: [], complete: true }; throw error; }
  const rows = new Map();
  let complete = !contents || contents.endsWith('\n');
  let previousSeq = 0;
  for (const line of contents.split('\n')) {
    if (!line.trim()) continue;
    let raw;
    try { raw = JSON.parse(line); }
    catch (_) { complete = false; continue; } // 中断留下的半行不影响读取。
    if (!Number.isSafeInteger(raw?.seq) || raw.seq < 1 || !['live', 'backfill'].includes(raw.source) || rows.has(raw.seq)) {
      complete = false;
      continue;
    }
    const fields = eventFields(raw, raw.source);
    if (!fields) { complete = false; continue; }
    rows.set(raw.seq, { seq: raw.seq, ...fields });
    if (raw.seq <= previousSeq) complete = false;
    previousSeq = raw.seq;
  }
  return {
    rows: [...rows.values()].sort((a, b) => b.seq - a.seq).slice(0, RETENTION),
    complete: complete && rows.size <= RETENTION,
  };
}

function appendRows(file, rows, { flag, syncDirectory = false }) {
  const fd = fs.openSync(file, flag, 0o600);
  try {
    writeAllSync(fd, rows.map((row) => JSON.stringify(row) + '\n').join(''));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (syncDirectory) fsyncDirectory(path.dirname(file));
}

function replaceRows(file, rows) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    appendRows(temporary, rows, { flag: 'wx' });
    fs.renameSync(temporary, file);
    fsyncDirectory(path.dirname(file));
  } finally {
    try { fs.unlinkSync(temporary); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function pageRows(rows, { cursor, limit } = {}) {
  if (cursor != null && (!Number.isSafeInteger(cursor) || cursor < 1)) throw new RangeError('cursor 必须是正整数');
  if (limit != null && (!Number.isSafeInteger(limit) || limit < 1)) throw new RangeError('limit 必须是正整数');
  const size = Math.min(limit ?? MAX_PAGE, MAX_PAGE);
  const page = rows.filter((row) => cursor == null || row.seq < cursor).slice(0, size + 1);
  const events = page.slice(0, size);
  return { events, nextCursor: page.length > size ? events.at(-1).seq : null };
}

function createSwitchJournal({ file, log = () => {} }) {
  let errors = 0;
  function append(events, source) {
    const fields = events.map((event) => eventFields(event, source)).filter(Boolean);
    if (!fields.length) return 0;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const lock = acquireInstanceLock(`${file}.lock`);
    try {
      const { rows, complete } = readJournal(file);
      let seq = rows[0]?.seq || 0;
      let additions = fields;
      if (source === 'backfill') {
        const seen = new Set(rows.map(eventKey));
        additions = fields.filter((event) => {
          const key = eventKey(event);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      }
      // 同时刻优先保留实时报账；历史回填不得挤掉已经保留的同一时刻记录。
      const candidates = source === 'live' ? [...additions, ...rows] : [...rows, ...additions];
      const selected = new Set(candidates.sort(newestAtFirst).slice(0, RETENTION));
      const retained = rows.filter((event) => selected.has(event));
      additions = additions.filter((event) => selected.has(event));
      if (!additions.length) return 0;
      if (source === 'backfill') additions.sort((a, b) => newestAtFirst(b, a));
      if (!Number.isSafeInteger(seq + additions.length)) throw new RangeError('切换事件序号已到上限');
      const newRows = additions.map((event) => ({ seq: ++seq, ...event }));
      if (complete && retained.length === rows.length && rows.length + newRows.length <= RETENTION) {
        appendRows(file, newRows, { flag: 'a', syncDirectory: !rows.length });
      } else {
        // 裁剪和修复损坏的行都通过同目录原子替换发布。
        replaceRows(file, [...retained.reverse(), ...newRows].slice(-RETENTION));
      }
      return additions.length;
    } finally {
      lock.release();
    }
  }
  return {
    get errors() { return errors; },
    read: (options) => pageRows(readJournal(file).rows, options),
    backfill: (events) => append(events, 'backfill'),
    record(event) {
      try { append([event], 'live'); }
      catch (error) {
        errors += 1;
        // 路径、账号和错误原文可能来自部署，只记录系统错误码。
        const code = typeof error?.code === 'string' && /^[A-Z_0-9]+$/.test(error.code) ? error.code : UNKNOWN;
        try { log(`切换事件写入失败（${code}，累计 ${errors} 次）`); }
        catch (_) { /* 账本和日志都不影响切换 */ }
      }
    },
  };
}

module.exports = { createSwitchJournal, journalPath, pageRows };

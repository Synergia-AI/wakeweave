// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { fileLines } = require('../../core/durable/file-lines');
const { HeartbeatRecordSource } = require('./heartbeat-record-source');

function hash(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
const LEDGER_V2_FLAG = 'ledger-v2.enabled';
// Unix 纪元零日是周四。按东八区日序号加三再整除七，使周一换分片号。
function shanghaiWeek(at) { return Math.floor((Math.floor((at + 8 * 3600 * 1000) / 86400000) + 3) / 7); }
function envelopeHash(record) {
  const { hash: ignored, ...body } = record;
  return hash(JSON.stringify(body));
}
function syncDirectory(directory) {
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function append(file, line) {
  const fd = fs.openSync(file, 'a', 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    const start = fs.fstatSync(fd).size;
    const buffer = Buffer.from(line);
    let offset = 0;
    while (offset < buffer.length) {
      const written = fs.writeSync(fd, buffer, offset, buffer.length - offset);
      if (written <= 0) throw new Error('heartbeat_journal_short_write');
      offset += written;
    }
    fs.fsyncSync(fd);
    return { offset: start, length: buffer.length - 1, digest: crypto.hash('sha256', buffer.subarray(0, -1), 'base64') };
  } finally { fs.closeSync(fd); }
}

function segmentFile(directory, index) {
  return path.join(directory, 'events.' + String(index).padStart(6, '0') + '.jsonl');
}
function validateRecord(record, ids, next, previousHash) {
  if (!record || record.version !== 1 || record.seq !== next
      || typeof record.id !== 'string' || !record.id || ids.has(record.id)
      || typeof record.type !== 'string' || !record.type
      || !Number.isSafeInteger(record.at) || record.at < 0
      || record.previousHash !== previousHash || record.hash !== envelopeHash(record)) {
    throw new Error('heartbeat_journal_integrity_failure');
  }
}
function scanSegments(directory, readOnly, accept) {
  let segment = 0, pendingRecovery = null;
  const files = fs.readdirSync(directory).filter(name => /^events\.\d{6}\.jsonl$/.test(name)).sort();
  let expectedRecovery = null;
  for (let index = 0; index < files.length; index++) {
    if (files[index] !== path.basename(segmentFile(directory, index))) throw new Error('heartbeat_journal_segment_gap');
    const file = segmentFile(directory, index);
    if (!readOnly) fs.chmodSync(file, 0o600);
    const fd = fs.openSync(file, 'r');
    let first = true;
    try {
      const size = fs.fstatSync(fd).size;
      let end = 0;
      for (const { raw, offset: start, terminated } of fileLines(fd, size, 0, Buffer.allocUnsafe(64 * 1024))) {
        end = start + raw.length + Number(terminated);
        let record;
        try { record = JSON.parse(raw.toString('utf8')); }
        catch (_) {
          if (terminated) throw new Error(`heartbeat_journal_corrupt_line:${index}:${start}`);
          expectedRecovery = { segment: index, offset: start, tailHash: hash(raw), tailBytes: raw.length };
          break;
        }
        if (expectedRecovery) {
          if (!first || record.type !== 'journal_recovery'
              || JSON.stringify(record.payload) !== JSON.stringify(expectedRecovery)) {
            throw new Error('heartbeat_journal_missing_recovery_marker');
          }
          expectedRecovery = null;
        } else if (record.type === 'journal_recovery') throw new Error('heartbeat_journal_unexpected_recovery');
        accept(record, file, start, raw);
        first = false;
        if (!terminated) {
          if (index !== files.length - 1) throw new Error('heartbeat_journal_unterminated_middle_segment');
          if (readOnly) throw new Error('heartbeat_journal_readonly_incomplete');
          append(file, '\n');
        }
      }
      if (end !== size) throw new Error('heartbeat_journal_short_read');
    } finally { fs.closeSync(fd); }
    segment = index;
    if (expectedRecovery && index === files.length - 1) {
      pendingRecovery = expectedRecovery;
      segment = index + 1;
    }
  }
  // A crash may create an empty new segment before its recovery marker.
  if (expectedRecovery && !pendingRecovery) pendingRecovery = expectedRecovery;
  if (readOnly && pendingRecovery) throw new Error('heartbeat_journal_readonly_incomplete');
  return { segment, pendingRecovery };
}

// 维护检查不持有运行时的回执索引和原文访问器，只保留查重和摘要链。
function scanHeartbeat(directory, visit) {
  const ids = new Set();
  let previousHash = null;
  scanSegments(directory, true, record => {
    validateRecord(record, ids, ids.size + 1, previousHash);
    ids.add(record.id);
    previousHash = record.hash;
    visit(record);
  });
}

// The engine is the sole writer. This is not an additional scheduler or poller.
// A torn last line is preserved byte-for-byte in its segment; recovery appends a
// verified marker to a new segment, rather than truncating the original archive.
class HeartbeatStore {
  constructor({ directory, readOnly = false }) {
    if (!directory) throw new Error('Missing heartbeat journal directory');
    this.directory = path.resolve(directory);
    this.readOnly = readOnly === true;
    if (!this.readOnly) {
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      fs.chmodSync(this.directory, 0o700);
    }
    this.source = new HeartbeatRecordSource();
    this.records = [];
    this.ids = new Map();
    this.recordsByType = new Map();
    this.recordsByRun = new Map();
    this.receiptStarts = [];
    this.receiptSettlements = [];
    this.projections = new Map();
    this.available = true;
    this.segment = 0;
    this.pendingRecovery = null;
    this.weekMark = null;
    this._load();
  }
  _file(index) { return segmentFile(this.directory, index); }
  // 仅当账本目录开启此标记时，才写第 2 版差量，
  // 并按东八区周一 00:00 换新段。读第 2 版和读多段一直都支持；关掉开关只回到第 1 版写法、不再换段，读的照旧。
  ledgerV2() {
    try { return fs.statSync(path.join(this.directory, LEDGER_V2_FLAG)).isFile(); } catch (_) { return false; }
  }
  // 跟已写过的最大周号比，不跟上一条比：迟到的记录（at 比前面早）留在当前段，
  // 后续定时记录也不会把同一周再切一段。停用时不记，重新启用时从原件重算。
  _rollWeek(type, at) {
    if (!this.ledgerV2()) { this.weekMark = null; return; }
    if (this.weekMark == null) this.weekMark = this.records.reduce((mark, record) => Math.max(mark, shanghaiWeek(record.at)), -Infinity);
    if (type === 'journal_recovery' || !this.records.length || shanghaiWeek(at) <= this.weekMark) return;
    let size = 0;
    try { size = fs.statSync(this._file(this.segment)).size; } catch (_) { return; } // 还没建的新段（恢复刚开的）不再往后跳
    if (size > 0) this.segment += 1;
  }
  _load() {
    const result = scanSegments(this.directory, this.readOnly, (record, file, start, raw) => {
      this._accept(record, file, start, raw.length, crypto.hash('sha256', raw, 'base64'));
    });
    this.segment = result.segment;
    this.pendingRecovery = result.pendingRecovery;
  }
  _accept(record, file, offset, length, digest) {
    validateRecord(record, this.ids, this.records.length + 1, this.records.at(-1)?.hash ?? null);
    this.records.push(record);
    this.ids.set(record.id, record);
    if (!this.recordsByType.has(record.type)) this.recordsByType.set(record.type, []);
    this.recordsByType.get(record.type).push(record);
    const runIds = new Set([record.payload?.runId, record.payload?.manifest?.runId,
      ...(record.type === 'heartbeat_slot' ? [record.payload?.slotId] : [])]);
    for (const runId of runIds) {
      if (typeof runId !== 'string' || !runId) continue;
      if (!this.recordsByRun.has(runId)) this.recordsByRun.set(runId, []);
      this.recordsByRun.get(runId).push(record);
    }
    if (record.type === 'heartbeat_tool_receipt') {
      const p = record.payload;
      // 冷恢复只会处理开始凭据和带完成证据的回执。缺损正文仍交给原恢复逻辑报错。
      if (p == null || p.phase === 'started') this.receiptStarts.push(record);
      if (p == null || (p.phase === 'completed' && p.evidence?.completed === true)) this.receiptSettlements.push(record);
    }
    this.source.bind(record, file, offset, length, digest);
  }
  _write(type, payload, id, at) {
    const previousHash = this.records.at(-1)?.hash ?? null;
    const body = { version: 1, seq: this.records.length + 1, id, at, type, payload, previousHash };
    const record = JSON.parse(JSON.stringify(body));
    record.hash = envelopeHash(record);
    // Validate before disk writes, using a separate instance-free check.
    if (typeof id !== 'string' || !id || typeof type !== 'string' || !type
        || !Number.isSafeInteger(at) || at < 0 || record.payload === undefined) throw new Error('Invalid heartbeat event');
    this._rollWeek(type, at);
    const file = this._file(this.segment);
    let location;
    try {
      location = append(file, `${JSON.stringify(record)}\n`);
      syncDirectory(this.directory);
    } catch (error) {
      // The append might have reached disk. Reopen and reconcile, never retry in-memory.
      this.available = false;
      throw error;
    }
    this.source.remember(record.seq, location.length, record.payload);
    this._accept(record, file, location.offset, location.length, location.digest);
    if (this.weekMark != null) this.weekMark = Math.max(this.weekMark, shanghaiWeek(at));
    return structuredClone(record);
  }
  append(type, payload, { id, at = Date.now() } = {}) {
    if (this.readOnly) throw new Error('heartbeat_journal_readonly');
    if (!this.available) throw new Error('heartbeat_journal_requires_reopen');
    if (type === 'journal_recovery') throw new Error('Reserved heartbeat event type');
    // Idempotence is semantic, not just a same-key bypass of a conflicting operation.
    const prior = this.ids.get(id);
    if (prior) {
      if (prior.type !== type || JSON.stringify(prior.payload) !== JSON.stringify(payload)) {
        throw new Error('heartbeat_event_conflict');
      }
      return structuredClone(prior);
    }
    if (this.pendingRecovery) {
      const recovery = this.pendingRecovery;
      this._write('journal_recovery', recovery, `recovery:${recovery.segment}:${recovery.tailHash}`, at);
      this.pendingRecovery = null;
    }
    return this._write(type, payload, id, at);
  }
  replay(reducer, initial) {
    return this.records.reduce((state, record) => reducer(state, structuredClone(record)), structuredClone(initial));
  }
  project(reducer, initial, { types, select = value => value, restore = null } = {}) {
    if (typeof reducer !== 'function' || typeof select !== 'function'
        || !Array.isArray(types) || types.some(type => typeof type !== 'string' || !type)) {
      throw new Error('Invalid heartbeat projection');
    }
    const key = JSON.stringify([...new Set(types)].sort());
    let variants = this.projections.get(reducer);
    if (!variants) this.projections.set(reducer, variants = new Map());
    let cached = variants.get(key);
    if (!cached) {
      cached = { seq: 0, state: structuredClone(initial) };
      if (typeof restore === 'function') {
        try {
          const saved = restore();
          if (saved && Number.isSafeInteger(saved.seq) && saved.seq >= 0 && saved.seq <= this.lastSeq
              && Object.hasOwn(saved, 'state')) cached = { seq: saved.seq, state: saved.state };
        } catch (_) { /* Optional derived cache failure rebuilds from originals. */ }
      }
    }
    const selected = new Set(types);
    try {
      // Sequence numbers are verified contiguous at load/append. Only new
      // committed records are reduced; engineering payloads are not cloned.
      for (let index = cached.seq; index < this.records.length; index++) {
        const record = this.records[index];
        if (selected.has(record.type)) cached.state = reducer(cached.state, structuredClone(record));
        cached.seq = record.seq;
      }
      variants.set(key, cached);
    } catch (error) {
      // A reducer can mutate before throwing. Never reuse a partial projection.
      variants.delete(key);
      throw error;
    }
    // No mutable journal/projection objects escape to callers.
    return structuredClone(select(cached.state));
  }
  get lastSeq() { return this.records.at(-1)?.seq ?? 0; }
  *recoveryReceipts({ started }) {
    const records = started ? this.receiptStarts : this.receiptSettlements;
    const count = records.length;
    for (let index = 0; index < count; index++) yield structuredClone(records[index]);
  }
  *iterateType(type, runId) {
    const records = runId === undefined ? this.recordsByType.get(type) : this.recordsByRun.get(runId);
    const count = records?.length ?? 0;
    for (let index = 0; index < count; index++) {
      if (records[index].type === type) yield structuredClone(records[index]);
    }
  }
  entries({ types, runId, afterSeq } = {}) {
    if (afterSeq !== undefined && (!Number.isSafeInteger(afterSeq) || afterSeq < 0)) throw new Error('Invalid heartbeat sequence selection');
    if (runId !== undefined && (typeof runId !== 'string' || !runId)) throw new Error('Invalid heartbeat run selection');
    if (types !== undefined && (!Array.isArray(types) || types.some(type => typeof type !== 'string' || !type))) {
      throw new Error('Invalid heartbeat event type selection');
    }
    const tail = records => {
      if (afterSeq === undefined) return records;
      let lo = 0, hi = records.length;
      while (lo < hi) {
        const middle = lo + Math.floor((hi - lo) / 2);
        if (records[middle].seq <= afterSeq) lo = middle + 1;
        else hi = middle;
      }
      return records.slice(lo);
    };
    if (runId !== undefined) {
      const selected = types === undefined ? null : new Set(types);
      return structuredClone(tail(this.recordsByRun.get(runId) || []).filter(record => !selected || selected.has(record.type)));
    }
    if (types === undefined) return structuredClone(tail(this.records));
    const selected = new Set(types);
    const records = [...selected].flatMap(type => tail(this.recordsByType.get(type) || []));
    records.sort((a, b) => a.seq - b.seq);
    return structuredClone(records);
  }
  pageEntries({ type, before = this.lastSeq + 1, limit = 30, from = 0, to = Number.MAX_SAFE_INTEGER } = {}) {
    if (typeof type !== 'string' || !type || !Number.isSafeInteger(before) || before < 1
        || !Number.isSafeInteger(limit) || limit < 1
        || !Number.isSafeInteger(from) || from < 0 || !Number.isSafeInteger(to) || to < from) {
      throw new Error('Invalid heartbeat page selection');
    }
    const records = this.recordsByType.get(type) || [];
    let lo = 0, hi = records.length;
    while (lo < hi) {
      const middle = lo + Math.floor((hi - lo) / 2);
      if (records[middle].seq < before) lo = middle + 1;
      else hi = middle;
    }
    const selected = [];
    for (let index = lo - 1; index >= 0 && selected.length < limit; index--) {
      const record = records[index];
      if (record.at >= from && record.at <= to) selected.push(record);
    }
    return structuredClone(selected);
  }
  has(id) { return this.ids.has(id); }
  get(id) { return this.ids.has(id) ? structuredClone(this.ids.get(id)) : null; }
}

module.exports = { HeartbeatStore, scanHeartbeat, LEDGER_V2_FLAG, shanghaiWeek };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fileLines } = require('../../core/durable/file-lines.js');
const { readRange } = require('../../core/durable/file-range.js');
const { readCheckpoint, writeCheckpoint } = require('../../core/durable/journal-checkpoint.js');
const { atomicWriteJson, appendFsynced, parseJournalLine } = require('./semantic-journal-io.js');
const { queueFileStatSignature, sameQueueFileStat, queueHeader, packHeader, unpackHeader,
  buildQueueIndex, updateQueueIndex } = require('./semantic-queue-index.js');
const { matchesSourceKeys, wantedSourceKeys, COVERING_STATUSES } = require('./semantic-source-identity.js');

const CHECKPOINT_VERSION = 'semantic-queue-headers-1';
// 账短时从头读只要几毫秒，不落检查点。尾段攒过这个长度、也长过检查点自己才重写，写它的开销摊薄后不随历史变大。
const CHECKPOINT_STEP_BYTES = 2 * 1024 ** 2;
const HEADER_BYTES = 320;

function queueRace() {
  return Object.assign(new Error('inbox.jsonl 在读取期间持续变化，拒绝使用可能撕裂的索引'),
    { code: 'SEMANTIC_MEMORY_QUEUE_RACE' });
}

class SemanticQueueJournal {
  constructor(queueFile, queueStateFile, clock, testHooks) {
    this.queueFile = queueFile;
    this.queueStateFile = queueStateFile;
    // 派生文件，随时可删。
    this.checkpointFile = path.join(path.dirname(queueFile), 'inbox.index.json');
    this.clock = clock;
    this.testHooks = testHooks;
    this.checkpointStep = count => testHooks?.checkpointStepBytes ?? Math.max(CHECKPOINT_STEP_BYTES, count * HEADER_BYTES);
    this.cachedIndex = null;
  }

  peek() { return this.cachedIndex; }

  release() { this.cachedIndex = null; }

  index() {
    const current = queueFileStatSignature(this.queueFile);
    if (this.cachedIndex && sameQueueFileStat(this.cachedIndex.signature, current)) return this.cachedIndex;
    const reason = this.cachedIndex ? 'external-change' : 'cold-start';
    this.cachedIndex = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const before = queueFileStatSignature(this.queueFile);
      let loaded;
      try { loaded = this._load(); } catch (error) {
        if (!sameQueueFileStat(before, queueFileStatSignature(this.queueFile))) continue;
        throw error;
      }
      const after = queueFileStatSignature(this.queueFile);
      if (!sameQueueFileStat(before, after)) continue;
      const { latest, tail, end, resumedFrom } = loaded;
      const savedEnd = this._checkpoint(latest, { end, savedEnd: resumedFrom, signature: after });
      // 末行还没有换行，本次认它，但不写进检查点，下次由后来的字节决定它算不算数。
      if (tail) latest.set(tail.packetId, tail);
      this.cachedIndex = { ...buildQueueIndex(latest, after), savedEnd };
      this.testHooks?.onQueueFullScan?.({ filePath: this.queueFile, reason, attempt,
        bytes: after.size, records: latest.size, resumedFrom });
      return this.cachedIndex;
    }
    throw queueRace();
  }

  // 有吻合的检查点就从它后面读，否则从头读。同一编号以最后一行为准，顺序按首次出现。
  _load() {
    let fd;
    try { fd = fs.openSync(this.queueFile, 'r'); } catch (error) {
      if (error.code === 'ENOENT') return { latest: new Map(), tail: null, end: 0, resumedFrom: 0 };
      throw error;
    }
    try {
      const saved = readCheckpoint(this.checkpointFile, CHECKPOINT_VERSION, fd);
      const resumedFrom = saved?.end ?? 0;
      const latest = new Map((saved?.state ?? []).map(row => [row[0], unpackHeader(row)]));
      let end = resumedFrom, lineNumber = 0, tail = null;
      const { size } = fs.fstatSync(fd);
      for (const { raw, offset, terminated } of fileLines(fd, size, resumedFrom, Buffer.allocUnsafe(64 * 1024))) {
        if (terminated) end = offset + raw.length + 1;
        lineNumber += 1;
        const text = raw.toString('utf8');
        if (!text.trim()) continue;
        const parsed = parseJournalLine(this.queueFile, text, { allowTornTail: !terminated, offset,
          lineNumber: resumedFrom ? null : lineNumber });
        if (!parsed.ok || !parsed.value?.packetId) continue;
        const header = queueHeader(parsed.value, offset, raw.length);
        if (terminated) latest.set(header.packetId, header);
        else tail = header;
      }
      return { latest, tail, end, resumedFrom };
    } finally { fs.closeSync(fd); }
  }

  // 返回检查点现在覆盖到哪里。
  _checkpoint(latest, { end, savedEnd, signature }) {
    if (end <= savedEnd || end - savedEnd < this.checkpointStep(latest.size)) return savedEnd;
    let fd;
    try {
      fd = fs.openSync(this.queueFile, 'r');
      return writeCheckpoint(this.checkpointFile, CHECKPOINT_VERSION, fd, { end, generation: signature },
        [...latest.values()].map(packHeader)) ? end : savedEnd;
    } catch (_) { return savedEnd; } finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  /** 按位置读回整条记录。索引建好后账又换了代，就丢掉检查点、从头重建一次再读。 */
  record(packetId) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const index = this.index();
      const header = index.latest.get(String(packetId || ''));
      if (!header) return null;
      const value = this._readAt(header, index.signature);
      if (value) return value;
      this.cachedIndex = null;
      fs.rmSync(this.checkpointFile, { force: true });
    }
    throw queueRace();
  }

  _readAt({ packetId, offset, length }, { dev, ino }) {
    let fd;
    try {
      fd = fs.openSync(this.queueFile, 'r');
      const stat = fs.fstatSync(fd, { bigint: true });
      if (String(stat.dev) !== dev || String(stat.ino) !== ino) return null;
      const text = readRange(fd, offset, Buffer.allocUnsafe(length)).toString('utf8');
      const { value } = parseJournalLine(this.queueFile, text, { offset });
      return String(value?.packetId) === packetId ? value : null;
    } catch (_) { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  records() { return [...this.index().latest.keys()].map(id => this.record(id)); }

  /** 可能和这些消息同源的在册记录。只按来源键粗筛，是不是同源由调用方拿原文判。 */
  sourceRecords(messages) {
    const wanted = wantedSourceKeys(messages);
    if (!wanted.size) return [];
    return [...this.index().latest.values()]
      .filter(header => COVERING_STATUSES.has(String(header.status || '')) && matchesSourceKeys(header.sources, wanted))
      .map(header => this.record(header.packetId));
  }

  writeState(index = this.index()) {
    atomicWriteJson(this.queueStateFile, {
      schemaVersion: 1,
      updatedAt: this.clock(),
      counts: Object.fromEntries(index.counts),
    });
    this.testHooks?.onQueueStateWrite?.({ counts: Object.fromEntries(index.counts) });
  }

  append(records, { writeState = true } = {}) {
    const candidates = records || [];
    const index = this.index();
    if (!candidates.length) {
      if (writeState) this.writeState(index);
      return 0;
    }
    const before = index.signature;
    let end = before.size;
    const headers = [];
    for (const record of candidates) {
      if (!record?.packetId) throw new Error('semantic durable queue record 缺少 packetId');
      end += appendFsynced(this.queueFile, record);
      const length = Buffer.byteLength(JSON.stringify(record));
      headers.push(queueHeader(record, end - length - 1, length));
    }
    const after = queueFileStatSignature(this.queueFile);
    const identityPreserved = before.exists
      ? after.exists && before.dev === after.dev && before.ino === after.ino
      : after.exists;
    let effectiveIndex;
    if (!identityPreserved || after.size !== end) {
      this.cachedIndex = null;
      effectiveIndex = this.index();
    } else {
      for (const header of headers) updateQueueIndex(index, header);
      index.signature = after;
      effectiveIndex = index;
      this.testHooks?.onQueueIncrement?.({ records: candidates.length });
      index.savedEnd = this._checkpoint(index.latest, { end, savedEnd: index.savedEnd, signature: after });
    }
    if (writeState) this.writeState(effectiveIndex);
    return candidates.length;
  }
}

module.exports = { SemanticQueueJournal };

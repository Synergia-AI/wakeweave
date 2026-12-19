// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { InboxCompactionGuard } = require('./inbox-compaction-guard');
const { compactInbox, readCompactFloor } = require('./inbox-compaction');
const { readRange, inboxLines } = require('./file-range');
const { writeAtomic, appendDurable } = require('./inbox-journal-io');
const { assertDurableRecordType } = require('../contracts/durable-record-type.js');
const { InboxRecordIndex, InboxRecordLocation, stateHeader, inboxRecordKind } = require('./inbox-record-index');
const { InboxBatches } = require('./inbox-batches');
const { InboxTransitions } = require('./inbox-transitions');
const { InboxQueries } = require('./inbox-queries');

class DurableInbox {
  constructor({
    filePath,
    log = console.log,
    maxBytes = 20 * 1024 * 1024,
    maxAttempts = 6,
    retryBaseMs = 2000,
    retryMaxMs = 5 * 60 * 1000,
    corruptionPolicy = 'fail-closed',
    tornTailRecovery = false,
  } = {}, createRecordType) {
    if (!filePath) throw new Error('DurableInbox 缺少 filePath');
    this.filePath = filePath;
    this.log = log;
    this.maxBytes = maxBytes;
    this.compactFloorFile = `${filePath}.compact-floor.json`;
    this.compactFloor = readCompactFloor(filePath, this.compactFloorFile);
    this.maxAttempts = Math.max(1, Number(maxAttempts) || 6);
    this.retryBaseMs = Math.max(100, Number(retryBaseMs) || 2000);
    this.retryMaxMs = Math.max(this.retryBaseMs, Number(retryMaxMs) || 5 * 60 * 1000);
    if (!['fail-closed', 'salvage'].includes(corruptionPolicy)) {
      throw new Error(`Unknown durable inbox corruptionPolicy: ${corruptionPolicy}`);
    }
    this.corruptionPolicy = corruptionPolicy;
    // 末尾半行的处理只给明确开启的写入方（桥本身），默认关，别的调用方行为不变。
    this.tornTailRecovery = tornTailRecovery === true;
    if (this.tornTailRecovery) this.compactionGuard = new InboxCompactionGuard(filePath, log);
    this.states = new InboxRecordIndex();
    this.updates = new InboxRecordIndex(true);
    this.deliveries = new Map();
    this.outboundAttempts = new Map();
    this.operationResults = new Map();
    this.inflight = new Set();
    this.appendsSinceCompactCheck = 0;
    const read = {
      getHeader: id => this.states.header(id), getOriginalHeader: id => this.updates.header(id),
      getState: id => this.states.get(id), getOriginal: id => this.updates.get(id),
      hasOriginal: id => this.updates.has(id), isInflight: id => this.inflight.has(id),
      headers: excluded => this.states.headers(excluded),
    };
    const append = entry => this.append(entry);
    const finishInflight = id => this.inflight.delete(id);
    this.recordType = assertDurableRecordType(createRecordType(append));
    this.queries = new InboxQueries({ ...read, entryCount: () => this.states.size,
      inflightCount: () => this.inflight.size, unfinishedHeaders: options => this.states.unfinishedHeaders(options) });
    this.transitions = new InboxTransitions({
      ...read, append, finishInflight, startInflight: id => this.inflight.add(id),
      maxAttempts: () => this.maxAttempts, retryMaxMs: () => this.retryMaxMs, retryBaseMs: () => this.retryBaseMs,
      validateActivity: entry => this.recordType.validateActivity(entry),
      recordActivity: activity => this.recordType.recordHeartbeatActivity(activity),
    });
    this.batches = new InboxBatches({
      ...read, append, finishInflight, isDone: id => this.isDone(id), markDone: id => this.markDone(id),
      indexOriginal: (id, update) => this.updates.set(id, update), indexState: (id, entry) => this.states.set(id, entry),
    });
    this._load();
  }

  _load() {
    let fd;
    try { fd = fs.openSync(this.filePath, 'r'); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return;
    }
    let malformed = 0;
    try {
      let size = fs.fstatSync(fd).size;
      if (this.tornTailRecovery) {
        // 只有「最后一行、没有换行、解析不了」的半行：原样另存证据、这次加载跳过它，并记日志；
        // 主文件这里不动（加载的进程不一定是写入方），由下一次追加在写入方里截掉。中间行坏了下面照旧 fail-closed。
        const separator = require('./jsonl-append-separator');
        const damaged = separator.tornJsonlTail(fd, size, this.recordType.completeRow);
        if (damaged) {
          const bytes = damaged.tail ? damaged.tail.length : damaged.length;
          const evidence = separator.saveTornTailEvidence(this.filePath, damaged.tail || { fd, start: damaged.start, length: bytes });
          this.log(`[spool] ${path.basename(this.filePath)} 末尾有一段没写完的半行（${bytes} 字节），原样存到 ${evidence}，这次加载跳过它`);
          size = damaged.start;
        }
      }
      let lineNumber = 0;
      for (const row of inboxLines(fd, size)) {
        const { offset } = row;
        lineNumber++;
        try {
          if (!row.raw && this.recordType.restoreRange?.(fd, this.filePath, offset, row.length)) continue;
          const raw = row.raw ?? readRange(fd, offset, Buffer.allocUnsafe(row.length));
          if ((row.raw || !this.recordType.restoreRange)
              && this.recordType.restoreSnapshot?.(raw, this.filePath, offset)) continue;
          const line = raw.toString('utf8');
          if (!line.trim()) continue;
          const entry = JSON.parse(line);
          this.recordType.restore(entry, { raw, fd, file: this.filePath, offset });
          this._indexRecord(entry, Number.isFinite(Number(entry.updateId)) && entry.update
            ? new InboxRecordLocation(this.filePath, offset, raw) : null);
        } catch (_) {
          malformed++;
          if (this.corruptionPolicy === 'fail-closed') {
            const failure = new Error(`Durable inbox ${path.basename(this.filePath)} is corrupt at line ${lineNumber}`);
            failure.code = 'DURABLE_INBOX_CORRUPT';
            failure.line = lineNumber;
            throw failure;
          }
        }
      }
    } finally { fs.closeSync(fd); }
    this.recordType.finishRestore?.();
    if (malformed) this.log(`[spool] salvage mode ignored ${malformed} malformed records`);
    // 非终态但状态行与 updates 索引都没有原文 = 不可恢复的孤儿：两条恢复通道
    // 都会跳过它，attempts 永不增长，因此也永远不会进 dead-letter 或触发通知。
    // 不自动改它的状态（那是破坏性写入且会打扰 owner），只让它可见。
    const orphans = [...this.states.headers()]
      .filter((entry) => !['done', 'dead-letter'].includes(entry.state))
      .filter((entry) => !entry.update && !this.updates.has(Number(entry.updateId)))
      .map((entry) => Number(entry.updateId));
    if (orphans.length) {
      this.log(
        `[spool] ⚠️ ${orphans.length} 条非终态记录已无原文，无法重放，需要人工处置：`
        + `${orphans.join(', ')}`,
      );
    }
  }

  append(entry) {
    const full = { at: new Date().toISOString(), ...entry };
    const snapshot = this.recordType.validate(full);
    const content = typeof snapshot === 'function' ? snapshot : `${JSON.stringify(full)}\n`;
    appendDurable(this.filePath, content, 0o600, this.tornTailRecovery ? this.log : null,
      this.recordType.locates?.(full), source => {
        this.recordType.index(full, source);
        this._indexRecord(full);
      }, this.recordType.completeRow);
    this.appendsSinceCompactCheck += 1;
    if (this.appendsSinceCompactCheck >= 100) {
      this.appendsSinceCompactCheck = 0;
      this.compactIfNeeded();
    }
    return full;
  }

  _indexRecord(entry, location) {
    if (Number.isFinite(Number(entry.updateId)) && entry.update) {
      if (location) this.updates.locate(Number(entry.updateId), location, stateHeader(entry).update);
      else this.updates.set(Number(entry.updateId), entry.update);
    }
    const kind = inboxRecordKind(entry);
    if (kind === 'outbound-ack') {
      for (const updateId of entry.updateIds || []) {
        this.deliveries.set(`${Number(updateId)}:${entry.deliveryKey}`, entry);
      }
    } else if (kind === 'outbound-attempt') {
      for (const updateId of entry.updateIds || []) {
        this.outboundAttempts.set(`${Number(updateId)}:${entry.deliveryKey}`, entry);
      }
    } else if (kind === 'group-batch') {
      this.batches.indexGroup(entry);
    } else if (kind === 'followup-batch') {
      this._indexFollowUpBatch(entry);
    } else if (kind === 'album-batch') {
      this._indexAlbumBatch(entry);
    } else if (kind === 'album-done') {
      this._indexAlbumDone(entry);
    } else if (kind === 'operation-result') {
      require('./group-stop').indexGroupStop(this, entry);
      this.operationResults.set(String(entry.operationKey), entry);
    } else if (kind === 'update') {
      if (location) this.states.locate(Number(entry.updateId), location, stateHeader(entry));
      else this.states.set(Number(entry.updateId), entry);
    }
  }

  get albumBatches() { return this.batches.albumBatches; }
  get albumBatchByUpdate() { return this.batches.albumBatchByUpdate; }
  get groupBatches() { return this.batches.groupBatches; }
  get groupBatchByUpdate() { return this.batches.groupBatchByUpdate; }

  receive(update, ...args) { return this.transitions.receive(update, ...args); }
  markProcessing(updateId, ...args) { return this.transitions.markProcessing(updateId, ...args); }
  markEngineRecovery(updateId, requestId, context, ...args) { return this.transitions.markEngineRecovery(updateId, requestId, context, ...args); }
  markGroupQueued(updateId, preparedMessage, ...args) { return this.transitions.markGroupQueued(updateId, preparedMessage, ...args); }
  markDone(updateId, ...args) { return this.transitions.markDone(updateId, ...args); }
  archiveTerminal(updateId, ...args) { return this.transitions.archiveTerminal(updateId, ...args); }
  adoptOwnerEdit(updateId, editedMessage, ...args) { return this.transitions.adoptOwnerEdit(updateId, editedMessage, ...args); }
  supersedeByOwnerEdit(updateId, ...args) { return this.transitions.supersedeByOwnerEdit(updateId, ...args); }
  archiveUnrecoverableOrphan(updateId, ...args) { return this.transitions.archiveUnrecoverableOrphan(updateId, ...args); }
  markFailed(updateId, error, ...args) { return this.transitions.markFailed(updateId, error, ...args); }
  markDeliveryUnknown(updateId, error, ...args) { return this.transitions.markDeliveryUnknown(updateId, error, ...args); }
  markDeliveryHeld(updateId, error, ...args) { return this.transitions.markDeliveryHeld(updateId, error, ...args); }
  requeueDeadLetter(updateId, ...args) { return this.transitions.requeueDeadLetter(updateId, ...args); }
  requeueDone(updateId, ...args) { return this.transitions.requeueDone(updateId, ...args); }
  requeueOperatorPaused(updateId, ...args) { return this.transitions.requeueOperatorPaused(updateId, ...args); }
  requeueFailed(updateId, ...args) { return this.transitions.requeueFailed(updateId, ...args); }
  _requeueTerminal(updateId, allowedStates, reason, ...args) { return this.transitions.requeueTerminal(updateId, allowedStates, reason, ...args); }
  markPaused(updateId, error, ...args) { return this.transitions.markPaused(updateId, error, ...args); }
  markOperatorPaused(updateId, error, ...args) { return this.transitions.markOperatorPaused(updateId, error, ...args); }

  _withUpdate(entry, ...args) { return this.queries.withUpdate(entry, ...args); }
  pendingCount() { return this.queries.pendingIds().length; }
  pendingEntries(...args) { return this.queries.pendingEntries(...args); }
  pendingMessage(...args) { return this.queries.pendingMessage(...args); }
  pendingUpdates(...args) { return this.queries.pendingUpdates(...args); }
  *retainedMediaRecoveryRecords() {
    for (const head of this.states.headers(['done'])) {
      yield this._withUpdate(this.states.get(Number(head.updateId)));
    }
    yield* this.groupBatches.values();
    yield* this.albumBatches.values();
    for (const [key, record] of this.operationResults) {
      if (key.startsWith('owner-edit:') && key.endsWith(':intent')
          && !this.getOperationResult(`owner-edit:${record.updateId}:done`)) yield record;
    }
  }
  isDone(updateId, ...args) { return this.queries.isDone(updateId, ...args); }
  getStateHeader(updateId) { return this.states.header(Number(updateId)); }
  getState(updateId, ...args) { return this.queries.getState(updateId, ...args); }
  inspect(updateId, ...args) { return this.queries.inspect(updateId, ...args); }
  inventory(...args) { return this.queries.inventory(...args); }
  status(...args) { return this.queries.status(...args); }
  chatIdForEntry(entry, ...args) { return this.queries.chatIdForEntry(entry, ...args); }
  chatIdForUpdate(update, ...args) { return this.queries.chatIdForUpdate(update, ...args); }
  dueEntryRunsInOrder(...args) { return this.queries.dueEntryRunsInOrder(...args); }
  dueEntriesInOrder(...args) { return this.queries.dueEntriesInOrder(...args); }
  _earlierUnfinishedIds(entry, ...args) { return this.queries.earlierUnfinishedIds(entry, ...args); }
  hasEarlierBlockedEntry(update, ...args) { return this.queries.hasEarlierBlockedEntry(update, ...args); }

  markGroupBatch(messages, ...args) { return this.batches.markGroupBatch(messages, ...args); }
  groupBatchForUpdate(updateId, ...args) { return this.batches.groupBatchForUpdate(updateId, ...args); }
  _indexAlbumBatch(record, ...args) { return this.batches.indexAlbumBatch(record, ...args); }
  _indexAlbumDone(record, ...args) { return this.batches.indexAlbumDone(record, ...args); }
  markAlbumBatch(updates, ...args) { return this.batches.markAlbumBatch(updates, ...args); }
  _indexFollowUpBatch(record, ...args) { return this.batches.indexFollowUpBatch(record, ...args); }
  markFollowUpBatch(updates, ...args) { return this.batches.markFollowUpBatch(updates, ...args); }
  markFollowUpDone(record, ...args) { return this.batches.markFollowUpDone(record, ...args); }
  latestFollowUpEdits(batchId, ...args) { return this.batches.latestFollowUpEdits(batchId, ...args); }
  followUpBatchForMessage(chatId, messageId, ...args) { return this.batches.followUpBatchForMessage(chatId, messageId, ...args); }
  mediaAlbumForMessage(chatId, messageId, ...args) { return this.batches.mediaAlbumForMessage(chatId, messageId, ...args); }
  albumBatchForUpdate(updateId, ...args) { return this.batches.albumBatchForUpdate(updateId, ...args); }
  hasLegacyCompletedAlbumSibling(update, ...args) { return this.batches.hasLegacyCompletedAlbumSibling(update, ...args); }
  markAlbumDone(record, ...args) { return this.batches.markAlbumDone(record, ...args); }

  markOperationResult(operationKey, updateId, result = {}) {
    const key = String(operationKey || '');
    if (!key) throw new Error('operation-result 缺 operationKey');
    const existing = this.operationResults.get(key);
    if (existing) return existing;
    return this.append({
      state: 'operation-result',
      operationKey: key,
      updateId: Number(updateId),
      result,
    });
  }

  getOperationResult(operationKey) {
    return this.operationResults.get(String(operationKey || '')) || null;
  }

  isDelivered(updateId, deliveryKey) {
    return this.deliveries.has(`${Number(updateId)}:${String(deliveryKey)}`);
  }

  markOutboundAck(updateIds, deliveryKey, details = {}) {
    const ids = [...new Set((updateIds || []).map(Number).filter(Number.isFinite))];
    if (!ids.length || !deliveryKey) return;
    const attempt = this.latestOutboundAttempt(ids[0], deliveryKey);
    const common = attempt && ids.every(id => this.latestOutboundAttempt(id, deliveryKey) === attempt);
    this.append({ state: 'outbound-ack', updateIds: ids, deliveryKey: String(deliveryKey),
      ...(common && { attemptNumber: attempt.attemptNumber }), ...details });
  }

  markOutboundAttempt(updateIds, deliveryKey, details = {}) {
    const ids = [...new Set((updateIds || []).map(Number).filter(Number.isFinite))];
    if (!ids.length || !deliveryKey) return null;
    const previousAttempt = ids.reduce((highest, id) => {
      const prior = this.outboundAttempts.get(`${id}:${String(deliveryKey)}`);
      return Math.max(highest, Number(prior?.attemptNumber || 0));
    }, 0);
    return this.append({
      state: 'outbound-attempt',
      updateIds: ids,
      deliveryKey: String(deliveryKey),
      attemptNumber: previousAttempt + 1,
      outcome: 'pending',
      ...details,
    });
  }

  latestOutboundAttempt(updateId, deliveryKey) {
    return this.outboundAttempts.get(`${Number(updateId)}:${String(deliveryKey)}`) || null;
  }

  compactIfNeeded() {
    compactInbox(this, entry => this._withUpdate(entry), next => {
      this.states = next.states;
      this.updates = next.updates;
      this.deliveries = next.deliveries;
      this.outboundAttempts = next.outboundAttempts;
      this.batches.replaceRetained(next.groups, next.albums);
      this.operationResults = next.operationResults;
    });
  }
}

module.exports = { DurableInbox, writeAtomic };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../contracts/diagnostic-error.cjs');

const fs = require('node:fs');
const { fileLines } = require('../durable/file-lines');
const { roundSourceId } = require('./memory-sources.js');
const {
  TRANSCRIPT_INDEX_VERSION,
  TRANSCRIPT_INDEX_FLUSH_BYTES,
  TRANSCRIPT_INDEX_FLUSH_RECORDS,
  readFileRange,
  transcriptAnchor,
  causalCheckpointDigest,
  writeJsonAtomic,
} = require('./history-transcript-io.js');

class CausalIndex {
  constructor(options, operations) {
    this.options = options;
    this.operations = operations;
    this._causalCache = null;
    this._resolved = new Map();
    this._resolvedBytes = 0;
    this._causalCommitted = null;
    this._transcriptMemorySourceIds = null;
    this._transcriptProcessedBytes = 0;
    this._checkpointLastWrittenBytes = 0;
    this._checkpointDirtyRecords = 0;
  }

  _causalKey(causalIds) {
    const ids = [...new Set((causalIds || []).map(String).filter(Boolean))].sort();
    return ids.length ? ids.join('|') : null;
  }

  _resetCausalCacheState() {
    this._causalCache = new Map();
    this._resolved.clear();
    this._resolvedBytes = 0;
    this._causalCommitted = new Set();
    this._transcriptMemorySourceIds = new Set();
    this._transcriptProcessedBytes = 0;
    this._checkpointLastWrittenBytes = 0;
    this._checkpointDirtyRecords = 0;
  }

  _readCausalCheckpoint() {
    try {
      const checkpoint = JSON.parse(fs.readFileSync(this.options.transcriptCheckpointFile, 'utf8'));
      if (checkpoint?.version !== TRANSCRIPT_INDEX_VERSION) throw new Error('版本不匹配');
      if (!checkpoint.source || !Array.isArray(checkpoint.causalLocators)) {
        throw new Error('结构不完整');
      }
      if (
        typeof checkpoint.stateSha256 !== 'string'
        || checkpoint.stateSha256 !== causalCheckpointDigest(checkpoint)
      ) {
        throw new Error('checkpoint 自身校验和不匹配');
      }
      const stat = fs.statSync(this.options.transcriptFile);
      const processedBytes = Math.trunc(Number(checkpoint.source.processedBytes));
      if (!Number.isSafeInteger(processedBytes) || processedBytes < 0 || processedBytes > stat.size) {
        throw new Error(`processedBytes 越界（${checkpoint.source.processedBytes} / ${stat.size}）`);
      }
      if (
        String(checkpoint.source.dev) !== String(stat.dev)
        || String(checkpoint.source.ino) !== String(stat.ino)
      ) {
        throw new Error('transcript 文件身份已变化');
      }
      const anchor = transcriptAnchor(this.options.transcriptFile, processedBytes);
      if (
        checkpoint.source.headSha256 !== anchor.headSha256
        || checkpoint.source.tailSha256 !== anchor.tailSha256
      ) {
        throw new Error('transcript 校验锚不匹配');
      }
      const causalLocators = checkpoint.causalLocators.map((pair) => {
        if (!Array.isArray(pair) || pair.length !== 2) throw new Error('causal locator 结构无效');
        const id = String(pair[0] || '');
        const locator = pair[1] || {};
        const offset = Math.trunc(Number(locator.offset));
        const length = Math.trunc(Number(locator.length));
        if (
          !id
          || !Number.isSafeInteger(offset)
          || offset < 0
          || !Number.isSafeInteger(length)
          || length <= 0
          || offset + length > processedBytes
        ) {
          throw new Error('causal locator 越界');
        }
        const normalized = { offset, length };
        if (locator.bootstrapRoundIndex !== undefined) {
          const index = Math.trunc(Number(locator.bootstrapRoundIndex));
          if (!Number.isSafeInteger(index) || index < 0) throw new Error('bootstrap round index 无效');
          normalized.bootstrapRoundIndex = index;
        }
        return [id, normalized];
      });
      return {
        processedBytes,
        causalLocators,
        committedKeys: Array.isArray(checkpoint.committedKeys)
          ? checkpoint.committedKeys.map(String).filter(Boolean)
          : [],
        memorySourceIds: Array.isArray(checkpoint.memorySourceIds)
          ? checkpoint.memorySourceIds.map(String).filter(Boolean)
          : [],
      };
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.options.log(`[history] causal index 无效，按 raw transcript 重建：${diagnosticError(error)}`);
      }
      return null;
    }
  }

  _hydrateCausalCheckpoint(checkpoint) {
    for (const [id, locator] of checkpoint.causalLocators) this._causalCache.set(id, locator);
    for (const key of checkpoint.committedKeys) this._causalCommitted.add(key);
    for (const id of checkpoint.memorySourceIds) this._transcriptMemorySourceIds.add(id);
    this._transcriptProcessedBytes = checkpoint.processedBytes;
    this._checkpointLastWrittenBytes = checkpoint.processedBytes;
  }

  _writeCausalCheckpoint({ force = false } = {}) {
    if (!this._causalCache || !fs.existsSync(this.options.transcriptFile)) return;
    const bytesSinceCheckpoint = this._transcriptProcessedBytes - this._checkpointLastWrittenBytes;
    if (
      !force
      && bytesSinceCheckpoint < TRANSCRIPT_INDEX_FLUSH_BYTES
      && this._checkpointDirtyRecords < TRANSCRIPT_INDEX_FLUSH_RECORDS
    ) return;
    try {
      const stat = fs.statSync(this.options.transcriptFile);
      if (this._transcriptProcessedBytes > stat.size) throw new Error('processedBytes 超过 transcript 大小');
      const anchor = transcriptAnchor(this.options.transcriptFile, this._transcriptProcessedBytes);
      const causalLocators = [...this._causalCache.entries()]
        .map(([id, locator]) => [String(id), {
          offset: locator.offset,
          length: locator.length,
          ...(locator.bootstrapRoundIndex !== undefined
            ? { bootstrapRoundIndex: locator.bootstrapRoundIndex }
            : {}),
        }])
        .sort((left, right) => left[0].localeCompare(right[0]));
      const checkpoint = {
        version: TRANSCRIPT_INDEX_VERSION,
        source: {
          dev: String(stat.dev),
          ino: String(stat.ino),
          processedBytes: this._transcriptProcessedBytes,
          ...anchor,
        },
        causalLocators,
        committedKeys: [...this._causalCommitted].sort(),
        memorySourceIds: [...this._transcriptMemorySourceIds].sort(),
      };
      writeJsonAtomic(this.options.transcriptCheckpointFile, {
        ...checkpoint,
        stateSha256: causalCheckpointDigest(checkpoint),
        updatedAt: new Date().toISOString(),
      });
      this._checkpointLastWrittenBytes = this._transcriptProcessedBytes;
      this._checkpointDirtyRecords = 0;
    } catch (error) {
      this.options.log(`[history] causal index 写入失败（raw transcript 不受影响）：${diagnosticError(error)}`);
    }
  }

  _applyTranscriptIndexEntry(entry, locator) {
    const key = this._causalKey(entry.causalIds);
    if (entry.type === 'bootstrap') {
      for (const [index, round] of (entry.rounds || []).entries()) {
        this._transcriptMemorySourceIds.add(roundSourceId(round, index));
        const roundIds = Array.isArray(round.causalIds) ? round.causalIds.map(String).filter(Boolean) : [];
        if (!roundIds.length) continue;
        const roundLocator = { ...locator, bootstrapRoundIndex: index };
        for (const id of roundIds) this._causalCache.set(id, roundLocator);
      }
      return;
    }
    if (entry.type === 'turn' || entry.type === 'turn_correction') {
      this._transcriptMemorySourceIds.add(
        entry.memorySourceId || roundSourceId({ ts: entry.at, causalIds: entry.causalIds }),
      );
    }
    if (!key) return;
    if (entry.type === 'turn' || entry.type === 'turn_correction') {
      for (const id of entry.causalIds.map(String)) this._causalCache.set(id, locator);
    }
    if (entry.type === 'turn_rewind') {
      for (const id of entry.causalIds.map(String)) this._causalCache.delete(id);
    }
    if (entry.type === 'active_commit') this._causalCommitted.add(key);
  }

  _scanTranscriptFrom(startOffset) {
    const fd = fs.openSync(this.options.transcriptFile, 'r');
    try {
      const stat = fs.fstatSync(fd);
      if (startOffset > stat.size) throw new Error(`扫描起点越界（${startOffset} / ${stat.size}）`);
      let completeRecords = 0, incompleteBytes = 0;
      for (const { offset, raw, terminated } of fileLines(fd, stat.size, startOffset)) {
        if (!terminated) { incompleteBytes = raw.length; break; }
        this._transcriptProcessedBytes = offset + raw.length + 1;
        completeRecords++;
        const line = raw.toString('utf8').trim();
        if (!line) continue;
        try {
          this._applyTranscriptIndexEntry(JSON.parse(line), { offset, length: raw.length });
        } catch (_) { /* 单行损坏不影响其余原件 */ }
      }
      this._checkpointDirtyRecords += completeRecords;
      return { completeRecords, incompleteBytes };
    } finally {
      fs.closeSync(fd);
    }
  }

  _ensureCausalCache() {
    if (this._causalCache) return;
    this._resetCausalCacheState();
    const checkpoint = this._readCausalCheckpoint();
    if (checkpoint) this._hydrateCausalCheckpoint(checkpoint);
    try {
      this.operations._scanTranscriptFrom(this._transcriptProcessedBytes);
      this._writeCausalCheckpoint({ force: true });
    } catch (error) {
      if (error.code !== 'ENOENT') this.options.log(`[history] raw transcript 读取失败：${diagnosticError(error)}`);
      // checkpoint 只是派生加速层；raw 读失败时不能继续信任其中的 committed/cache
      // 状态，否则可能把无法从原文复核的轮次当成已提交而跳过。
      this._resetCausalCacheState();
    }
  }

  _resolveCausalLocator(locator) {
    if (!locator) return null;
    const key = `${locator.offset}:${locator.length}:${locator.bootstrapRoundIndex ?? ''}`;
    if (this._resolved.has(key)) return this._resolved.get(key).value;
    let resolved = null;
    try {
      const line = readFileRange(this.options.transcriptFile, locator.offset, locator.length).toString('utf8').trim();
      const entry = JSON.parse(line);
      if (locator.bootstrapRoundIndex !== undefined) {
        const round = entry.type === 'bootstrap' ? entry.rounds?.[locator.bootstrapRoundIndex] : null;
        if (round) {
          const roundIds = Array.isArray(round.causalIds) ? round.causalIds.map(String).filter(Boolean) : [];
          resolved = {
            type: 'turn',
            at: round.ts || entry.at,
            causalIds: roundIds,
            user: String(round.user || ''),
            assistant: String(round.assistant || ''),
            ingressOnly: round.ingressOnly === true,
            groupIngress: round.groupIngress === true,
            chunks: [{ kind: 'content', text: String(round.assistant || '') }],
          };
        }
      } else if (entry.type === 'turn' || entry.type === 'turn_correction') {
        resolved = entry;
      }
    } catch (error) {
      this.options.log(`[history] causal index 定位的 transcript 记录无法恢复：${diagnosticError(error)}`);
    }
    // 多个因果编号可共用一条原文。只复用近期的小记录，超过预算的单条直接返回。
    const budget = 1024 * 1024;
    if (locator.length <= budget) {
      while (this._resolved.size >= 64 || this._resolvedBytes + locator.length > budget) {
        const first = this._resolved.keys().next().value;
        this._resolvedBytes -= this._resolved.get(first).length;
        this._resolved.delete(first);
      }
      this._resolved.set(key, { value: resolved, length: locator.length });
      this._resolvedBytes += locator.length;
    }
    return resolved;
  }

  _resolveCausalId(id) {
    return this._resolveCausalLocator(this._causalCache.get(String(id)));
  }

  knownMemorySourceIds() {
    this._ensureCausalCache();
    // memory worker 自己从不 append transcript，增量扫描只在
    // _appendTranscript 里推进，于是 worker 启动后聊天进程新写的轮次永远不在这个集合里，
    // 折叠后被编译清单误报成 missingRequiredIds。读之前先把文件新增部分扫进来（只更新
    // 内存，不写 checkpoint——checkpoint 归聊天进程写）。
    try {
      const { size } = fs.statSync(this.options.transcriptFile);
      if (size > this._transcriptProcessedBytes) this.operations._scanTranscriptFrom(this._transcriptProcessedBytes);
    } catch (error) {
      if (error.code !== 'ENOENT') this.options.log(`[history] 刷新已知来源失败，沿用已有集合：${diagnosticError(error)}`);
    }
    return [...this._transcriptMemorySourceIds];
  }

  findTurnByCausalIds(causalIds) {
    const ids = [...new Set((causalIds || []).map(String).filter(Boolean))];
    if (!ids.length) return null;
    this._ensureCausalCache();
    const entries = ids.map((id) => this._resolveCausalId(id));
    if (entries.some((entry) => !entry)) return null;
    if (!entries.every((entry, index) => entry.causalIds.map(String).includes(ids[index]))) return null;
    const firstKey = this._causalKey(entries[0].causalIds);
    return entries.every((entry) => this._causalKey(entry.causalIds) === firstKey) ? entries[0] : null;
  }

  causalCoverage(causalIds) {
    const ids = [...new Set((causalIds || []).map(String).filter(Boolean))];
    if (!ids.length) return { turn: null, overlap: false };
    this._ensureCausalCache();
    const found = ids.map((id) => this._resolveCausalId(id));
    if (found.every((entry) => !entry)) return { turn: null, overlap: false };
    if (found.some((entry) => !entry)) return { turn: null, overlap: true };
    if (!found.every((entry, index) => entry.causalIds.map(String).includes(ids[index]))) {
      return { turn: null, overlap: true };
    }
    const firstKey = this._causalKey(found[0].causalIds);
    if (!found.every((entry) => this._causalKey(entry.causalIds) === firstKey)) {
      return { turn: null, overlap: true };
    }
    return { turn: found[0], overlap: false };
  }

  isCausalCommitted(causalIds) {
    const key = this._causalKey(causalIds);
    if (!key) return true;
    this._ensureCausalCache();
    return this._causalCommitted.has(key);
  }

  recordAppend(full) {
    const key = this._causalKey(full.causalIds);
    if (this._causalCache) {
      try {
        this.operations._scanTranscriptFrom(this._transcriptProcessedBytes);
        this._writeCausalCheckpoint();
      } catch (error) {
        this.options.log(`[history] causal index 增量更新失败，下次启动会从 checkpoint 重放：${diagnosticError(error)}`);
      }
    } else if (full.type === 'turn' || full.type === 'turn_correction' || key) {
      this._ensureCausalCache();
    }
  }
}

module.exports = {
  CausalIndex,
};

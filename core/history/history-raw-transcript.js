// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../contracts/diagnostic-error.cjs');

const fs = require('node:fs');
const path = require('node:path');
const { fileLines } = require('../durable/file-lines');
const { roundSourceId } = require('./memory-sources.js');
const {
  fsyncDirectoryFor,
  readFirstCompleteJsonlRecord,
  sha256FilePrefix,
  transcriptHashState,
} = require('./history-transcript-io.js');

class RawTranscript {
  constructor(options, operations) {
    this.options = options;
    this.operations = operations;
    this._transcriptProofState = null;
  }

  _ensureTranscriptBootstrap() {
    const first = readFirstCompleteJsonlRecord(this.options.transcriptFile);
    if (first.entry?.type === 'bootstrap') {
      fs.chmodSync(this.options.transcriptFile, 0o600);
      return;
    }
    if (!first.empty) {
      const error = new Error(
        first.incomplete
          ? 'raw transcript 首条记录不完整，拒绝在损坏尾部追加 bootstrap'
          : first.parseError
            ? `raw transcript 首条记录损坏：${first.parseError.message}`
            : `raw transcript 首条记录不是 bootstrap（实际 ${String(first.entry?.type || 'unknown')}）`,
      );
      error.code = 'TRANSCRIPT_BOOTSTRAP_HEAD_INVALID';
      throw error;
    }
    // 第一次启用 raw transcript 时，必须在任何 reset/fold/write 之前把现有 active
    // summary + rounds 原样 fsync 进去。否则部署后的第一次成功 fold 仍可能删掉
    // 部署前的原始轮次，而 transcript 里没有副本。
    const existing = this.operations._load();
    this._appendTranscript({
      type: 'bootstrap',
      summaryHistory: existing.summaryHistory,
      rounds: existing.rounds,
    });
  }

  _appendTranscript(entry) {
    const full = { at: new Date().toISOString(), ...entry };
    if (
      (full.type === 'turn' || full.type === 'turn_correction')
      && !full.memorySourceId
    ) {
      full.memorySourceId = roundSourceId({ ts: full.at, causalIds: full.causalIds });
    }
    fs.mkdirSync(path.dirname(this.options.transcriptFile), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.dirname(this.options.transcriptFile), 0o700);
    const fd = fs.openSync(this.options.transcriptFile, 'a+', 0o600);
    try {
      const before = fs.fstatSync(fd);
      let separator = '';
      if (before.size > 0) {
        const lastByte = Buffer.alloc(1);
        fs.readSync(fd, lastByte, 0, 1, before.size - 1);
        if (lastByte[0] !== 0x0a) separator = '\n';
      }
      const payload = Buffer.from(`${separator}${JSON.stringify(full)}\n`, 'utf8');
      let offset = 0;
      while (offset < payload.length) {
        const written = fs.writeSync(fd, payload, offset, payload.length - offset);
        if (written === 0) throw Object.assign(new Error('Transcript write made no progress'), { code: 'EIO' });
        offset += written;
      }
      fs.fsyncSync(fd);
      if (this._transcriptProofState) {
        if (this._transcriptProofState.bytes === before.size) {
          this._transcriptProofState.hash.update(payload);
          this._transcriptProofState.bytes += payload.length;
        } else {
          // Another writer or an external edit invalidated the rolling state.
          // Rebuild lazily before the next proof instead of blessing it.
          this._transcriptProofState = null;
        }
      }
    } finally { fs.closeSync(fd); }
    fs.chmodSync(this.options.transcriptFile, 0o600);
    fsyncDirectoryFor(this.options.transcriptFile);
    this.operations.recordAppend(full);
    return full;
  }

  _ensureTranscriptProofState() {
    if (this._transcriptProofState) return this._transcriptProofState;
    this._transcriptProofState = transcriptHashState(this.options.transcriptFile);
    return this._transcriptProofState;
  }

  transcriptProof() {
    const state = this._ensureTranscriptProofState();
    return {
      schemaVersion: 1,
      transcriptBytes: state.bytes,
      transcriptSha256: state.hash.copy().digest('hex'),
      memorySourceCount: this.operations.knownMemorySourceIds().length,
    };
  }

  verifyTranscriptProof(expectedProof = null) {
    if (!expectedProof) return { passed: true, errors: [] };
    const errors = [];
    const prefixBytes = Number(expectedProof.transcriptBytes);
    const sourceCount = Number(expectedProof.memorySourceCount);
    if (
      expectedProof.schemaVersion !== 1
      || !Number.isInteger(prefixBytes)
      || prefixBytes < 0
      || !/^[a-f0-9]{64}$/.test(String(expectedProof.transcriptSha256 || ''))
      || !Number.isInteger(sourceCount)
      || sourceCount < 0
    ) {
      return { passed: false, errors: ['memory-proof:invalid'] };
    }
    const stat = fs.statSync(this.options.transcriptFile);
    if (stat.size < prefixBytes) {
      errors.push('memory-proof:truncated');
    } else {
      try {
        if (sha256FilePrefix(this.options.transcriptFile, prefixBytes) !== expectedProof.transcriptSha256) {
          errors.push('memory-proof:prefix-mismatch');
        }
      } catch (error) {
        errors.push(`memory-proof:${diagnosticError(error)}`);
      }
    }
    if (this.operations.knownMemorySourceIds().length < sourceCount) {
      errors.push('memory-proof:source-count-regressed');
    }
    return { passed: errors.length === 0, errors };
  }

  hasDurableAuthority() {
    const first = readFirstCompleteJsonlRecord(this.options.transcriptFile);
    if (first.entry?.type === 'bootstrap') {
      if ((first.entry.rounds || []).length || (first.entry.summaryHistory || []).length) return true;
    }
    const fd = fs.openSync(this.options.transcriptFile, 'r');
    try {
      let completeRecords = 0;
      for (const { raw } of fileLines(fd)) {
        try { JSON.parse(raw.toString('utf8')); } catch (_) { continue; }
        if (++completeRecords > 1) return true;
      }
    } finally { fs.closeSync(fd); }
    return false;
  }

  _commitCausal(causalIds) {
    if (this.operations._causalKey(causalIds) && !this.operations.isCausalCommitted(causalIds)) {
      this._appendTranscript({ type: 'active_commit', causalIds });
    }
  }
}

module.exports = {
  RawTranscript,
};

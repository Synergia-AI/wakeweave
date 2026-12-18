// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { fsyncDirectoryFor } = require('../../core/history/conversation-history.js');

function persistSnapshot(file, maxBytes, value) {
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized) > maxBytes) {
    const error = new Error(`memory context snapshot 超过上限 ${maxBytes} bytes，保留上一版`);
    error.code = 'MEMORY_SNAPSHOT_TOO_LARGE';
    error.nonRetryable = true;
    throw error;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, serialized, { encoding: 'utf8', mode: 0o600 });
  const fd = fs.openSync(tmp, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  if (fs.existsSync(file)) {
    const previous = `${file}.previous`;
    fs.copyFileSync(file, previous);
    fs.chmodSync(previous, 0o600);
    const previousFd = fs.openSync(previous, 'r');
    try { fs.fsyncSync(previousFd); } finally { fs.closeSync(previousFd); }
  }
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
  fsyncDirectoryFor(file);
  return { status: 'written', bytes: Buffer.byteLength(value.text), workerPid: process.pid };
}

function readSnapshot(file, maxBytes, cached, log) {
  if (!file) return null;
  const candidates = [file, `${file}.previous`];
  for (const [index, candidate] of candidates.entries()) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.size > maxBytes) throw new Error(`文件超过 ${maxBytes} bytes`);
      const signature = `${candidate}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
      if (cached?.signature === signature) return cached;
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (parsed?.schemaVersion !== 1 || typeof parsed.text !== 'string') throw new Error('schema 无效');
      const hash = createHash('sha256').update(parsed.text, 'utf8').digest('hex');
      if (parsed.contentSha256 !== hash) throw new Error('contentSha256 不匹配');
      if (parsed.summaryHistoryCoverage !== undefined) {
        const coverageHash = createHash('sha256')
          .update(JSON.stringify(parsed.summaryHistoryCoverage), 'utf8')
          .digest('hex');
        if (parsed.summaryHistoryCoverageSha256 !== coverageHash) {
          throw new Error('summaryHistoryCoverageSha256 不匹配');
        }
      }
      if (index > 0) log('[memory] 当前快照损坏，使用上一份已验证快照');
      return { signature, value: parsed };
    } catch (error) {
      if (index === 0 && error.code !== 'ENOENT') log(`[memory] 当前上下文快照不可用：${diagnosticError(error)}`);
    }
  }
  return null;
}

module.exports = { persistSnapshot, readSnapshot };

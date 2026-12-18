// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const requestIdPattern = /^[a-f0-9]{32}$/;
const ownerPattern = /^[a-f0-9]{32}$/;

function relayOwnerFor(queueDirectory) {
  return createHash('sha256').update(queueDirectory).digest('hex').slice(0, 32);
}

function temporaryRelayRequest({ relayDir, id, relayOwner }) {
  const prefix = ownerPattern.test(relayOwner) ? `card-writer-${relayOwner}-` : '';
  return path.join(relayDir, 'requests', `${prefix}${id}.json.tmp`);
}

function syncPath(file) {
  const fd = fs.openSync(file, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function syncRelayDirectory(file) {
  syncPath(path.dirname(file));
}

function removeTemporaryRelayRequest(file) {
  try { fs.unlinkSync(file); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  syncRelayDirectory(file);
}

function prepareRelayRequest(file, request, persist) {
  let created = false;
  let committing = false;
  try {
    const fd = fs.openSync(file, 'wx', 0o600);
    created = true;
    try {
      fs.writeFileSync(fd, JSON.stringify(request));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    syncRelayDirectory(file);
    committing = true;
    persist?.();
  } catch (error) {
    if (created && (!committing || error.cardWriterResumeUncommitted === true)) {
      removeTemporaryRelayRequest(file);
    }
    throw error;
  }
}

function recoverRelayTemporaries({ relayDirs, leaseDirs, failedDir, relayOwner, log = console.error }) {
  const prefix = `card-writer-${relayOwner}-`;
  const candidates = [];
  for (const relayDir of new Set(relayDirs.filter(Boolean).map(dir => path.resolve(dir)))) {
    const directory = path.join(relayDir, 'requests');
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.startsWith(prefix) && /^[a-f0-9]{32}\.json\.tmp$/.test(entry.name.slice(prefix.length))) {
        candidates.push(path.join(directory, entry.name));
      }
    }
  }
  if (!candidates.length) return;
  const referenced = new Set();
  let unresolved = false;
  for (const directory of leaseDirs) {
    for (const name of fs.readdirSync(directory).filter(name => /^[a-f0-9]{64}\.json$/.test(name))) {
      const jobId = name.slice(0, -5);
      let job;
      try { job = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')); }
      catch (error) {
        if (error.code === 'ENOENT') continue;
        if (!(error instanceof SyntaxError)) throw error;
      }
      if (job?.jobId !== jobId) {
        unresolved = true;
        const kind = directory === failedDir ? '隔离原件' : '任务租约不可解析';
        log(`[memory-worker] 文件中继对账跳过${kind} job=${jobId}；需人工核对`);
        continue;
      }
      for (const record of Object.values(job.cardWriterResume || {})) {
        const state = record?.state;
        if (!state || !Object.hasOwn(state, 'relayDir')) continue;
        if (typeof state.relayDir === 'string' && path.isAbsolute(state.relayDir) && requestIdPattern.test(state.id)) {
          referenced.add(temporaryRelayRequest(state));
        } else {
          unresolved = true;
          log(`[memory-worker] 文件中继对账跳过无效票据 job=${jobId}；需人工核对`);
        }
      }
    }
  }
  for (const file of candidates) {
    if (referenced.has(file)) continue;
    // 临时名只有队列前缀和中继编号，无法反推它是否来自不可解析的任务。
    if (unresolved) {
      const id = path.basename(file).slice(prefix.length, prefix.length + 32);
      log(`[memory-worker] 文件中继临时票据保留 relay=${id}；归属需人工核对`);
    } else removeTemporaryRelayRequest(file);
  }
}

module.exports = { relayOwnerFor, temporaryRelayRequest, prepareRelayRequest, syncRelayDirectory, recoverRelayTemporaries };

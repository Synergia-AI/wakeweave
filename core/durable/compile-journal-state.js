// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { sha256, atomicWritePrivate } = require('./compile-journal-io');

function nonEmptyLines(raw) {
  const lines = [];
  let start = 0;
  for (let index = 0; index <= raw.length; index += 1) {
    if (index !== raw.length && raw[index] !== 0x0a) continue;
    const line = raw.subarray(start, index);
    start = index + 1;
    let nonWhitespace = false;
    for (const byte of line) {
      if (![0x09, 0x0a, 0x0d, 0x20].includes(byte)) {
        nonWhitespace = true;
        break;
      }
    }
    if (nonWhitespace) lines.push(Buffer.from(line));
  }
  return lines;
}

function lineBuffer(lines) {
  if (!lines.length) return Buffer.alloc(0);
  return Buffer.concat(lines.flatMap((line) => [line, Buffer.from('\n')]));
}

function readLastLineDigest(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (stat.size <= 0) return null;
  const fd = fs.openSync(filePath, 'r');
  let position = stat.size;
  let suffix = Buffer.alloc(0);
  try {
    while (position > 0) {
      const readSize = Math.min(64 * 1024, position);
      position -= readSize;
      const chunk = Buffer.allocUnsafe(readSize);
      fs.readSync(fd, chunk, 0, readSize, position);
      suffix = Buffer.concat([chunk, suffix]);
      let end = suffix.length;
      while (
        end > 0
        && [0x09, 0x0a, 0x0d, 0x20].includes(suffix[end - 1])
      ) end -= 1;
      if (end <= 0) continue;
      const newline = suffix.lastIndexOf(0x0a, end - 1);
      if (newline >= 0 || position === 0) {
        return sha256(suffix.subarray(newline + 1, end));
      }
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function scanActive(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') raw = Buffer.alloc(0);
    else throw error;
  }
  const lines = nonEmptyLines(raw);
  const stat = fs.existsSync(filePath) ? fs.statSync(filePath) : null;
  return {
    raw,
    lines,
    activeBytes: raw.length,
    activeRecords: lines.length,
    activeDevice: stat?.dev ?? null,
    activeInode: stat?.ino ?? null,
    tailSha256: lines.length ? sha256(lines.at(-1)) : null,
  };
}

function stateFileFor(filePath) {
  return `${filePath}.active-state.json`;
}

function archiveDirectoryFor(filePath) {
  return `${filePath}.archive`;
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    return null;
  }
}

function stateMatches(filePath, state) {
  if (!state || state.schemaVersion !== 1) return false;
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    return error.code === 'ENOENT'
      && Number(state.activeBytes) === 0
      && Number(state.activeRecords) === 0;
  }
  return Number(state.activeBytes) === stat.size
    && Number(state.activeDevice) === stat.dev
    && Number(state.activeInode) === stat.ino
    && String(state.tailSha256 || '') === String(readLastLineDigest(filePath) || '');
}

function activeState(filePath) {
  const saved = readJson(stateFileFor(filePath));
  if (stateMatches(filePath, saved)) return saved;
  const scanned = scanActive(filePath);
  return {
    schemaVersion: 1,
    activeBytes: scanned.activeBytes,
    activeRecords: scanned.activeRecords,
    activeDevice: scanned.activeDevice,
    activeInode: scanned.activeInode,
    tailSha256: scanned.tailSha256,
  };
}

function persistState(filePath, state, limits) {
  atomicWritePrivate(stateFileFor(filePath), `${JSON.stringify({
    schemaVersion: 1,
    sourceFile: path.basename(filePath),
    activeBytes: state.activeBytes,
    activeRecords: state.activeRecords,
    activeDevice: state.activeDevice,
    activeInode: state.activeInode,
    tailSha256: state.tailSha256,
    maxRecords: limits.maxRecords,
    maxBytes: limits.maxBytes,
    retainRecords: limits.retainRecords,
    retainBytes: limits.retainBytes,
    updatedAt: new Date().toISOString(),
  }, null, 2)}\n`);
}

module.exports = { lineBuffer, scanActive, stateFileFor, archiveDirectoryFor, activeState, persistState };

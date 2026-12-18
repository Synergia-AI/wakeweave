// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const slots = 16;
const maxRecordBytes = 64 * 1024;
const retentionMs = 24 * 60 * 60 * 1000;
const monitoredDirectories = new Set();

function privateDirectory(dir) {
  const info = fs.lstatSync(dir, { throwIfNoEntry: false });
  return info?.isDirectory() && (info.mode & 0o077) === 0 && info.uid === process.getuid();
}

function availableSlots(dir) {
  const files = [];
  const cutoff = Date.now() - retentionMs;
  for (let slot = 0; slot < slots; slot++) {
    const file = path.join(dir, `rejection-${slot}.json`);
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (info?.isFile() && info.mtimeMs <= cutoff) {
      try { fs.unlinkSync(file); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (!info || (info.isFile() && info.mtimeMs <= cutoff)) files.push(file);
  }
  return files;
}

function fingerprint(text) {
  const bytes = Buffer.byteLength(text);
  if (bytes > maxRecordBytes) throw new RangeError('排障记录超出体积上限');
  return { bytes, sha256: createHash('sha256').update(text).digest('hex') };
}

function startPublicDiagnosticRetention(root) {
  const dir = path.resolve(root, 'provider-rejections');
  if (!monitoredDirectories.has(dir)) {
    const sweep = () => {
      try { if (privateDirectory(dir)) availableSlots(dir); }
      catch { /* 排障文件的清理失败不能中断服务。 */ }
    };
    sweep();
    setInterval(sweep, 60_000).unref();
    monitoredDirectories.add(dir);
  }
  return dir;
}

function writePublicDiagnostic(root, tag, status, bodyText, response) {
  const dir = startPublicDiagnosticRetention(root);
  if (Buffer.byteLength(bodyText) > maxRecordBytes) return;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!privateDirectory(dir)) return;
  const available = availableSlots(dir);
  if (!available.length) return;
  const raw = JSON.stringify({ status, request: fingerprint(bodyText),
    response: fingerprint(JSON.stringify(response ?? null)) });
  if (Buffer.byteLength(raw) > maxRecordBytes) return;
  for (const file of available) {
    try {
      fs.writeFileSync(file, raw, { flag: 'wx', mode: 0o600 });
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

module.exports = { startPublicDiagnosticRetention, writePublicDiagnostic };

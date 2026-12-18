// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function readRegular(file, sync = false) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('artifact_not_regular_file');
    const bytes = fs.readFileSync(fd);
    if (sync) { fs.fchmodSync(fd, 0o400); fs.fsyncSync(fd); }
    return bytes;
  } finally { fs.closeSync(fd); }
}
function snapshotDirectory(store) {
  const root = fs.realpathSync(store.directory);
  const directory = path.join(root, 'artifacts');
  try { fs.mkdirSync(directory, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (fs.lstatSync(directory).isSymbolicLink() || !fs.lstatSync(directory).isDirectory()
      || fs.realpathSync(directory) !== directory) throw new Error('artifact_snapshot_directory_invalid');
  return directory;
}
function syncDirectory(directory) {
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// Freeze the bytes actually read after the write, not a mutable pathname. Later
// appends create another artifact; held drafts keep this exact original version.
function captureArtifact({ store, artifactRef, file, runId, mode, expectedBytes = null }) {
  if (typeof artifactRef !== 'string' || !artifactRef || typeof runId !== 'string' || !runId
      || !path.isAbsolute(file) || !['create', 'append', 'read', 'replace'].includes(mode)) throw new Error('artifact_capture_invalid');
  const data = readRegular(file);
  if (expectedBytes !== null && (!Buffer.isBuffer(expectedBytes) || !data.equals(expectedBytes))) {
    throw new Error('artifact_snapshot_source_changed');
  }
  const hash = sha256(data);
  const directory = snapshotDirectory(store);
  const fileName = `${sha256(Buffer.from(artifactRef))}.bin`;
  const target = path.join(directory, fileName);
  let fd;
  try {
    fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
      | (fs.constants.O_NOFOLLOW || 0), 0o600);
    let offset = 0;
    while (offset < data.length) {
      const count = fs.writeSync(fd, data, offset, data.length - offset);
      if (count <= 0) throw new Error('artifact_snapshot_short_write');
      offset += count;
    }
    fs.fchmodSync(fd, 0o400);
    fs.fsyncSync(fd);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const prior = readRegular(target, true);
    if (prior.length !== data.length || sha256(prior) !== hash) throw new Error('artifact_snapshot_conflict');
  } finally { if (fd !== undefined) fs.closeSync(fd); }
  syncDirectory(directory);
  syncDirectory(path.dirname(directory));
  return { artifactRef, path: file, mode, bytes: data.length, sha256: hash, runId,
    snapshot: { fileName, bytes: data.length, sha256: hash } };
}

// Only a successful journal receipt can resolve a reference. Never accept paths
// or a model-supplied manifest as an attachment/download authorization.
function resolveArtifact({ store, artifactRef, validateBytes = null }) {
  if (typeof artifactRef !== 'string' || !artifactRef) throw new Error('artifact_reference_invalid');
  const record = store.get(`${artifactRef}:result`);
  const manifest = record?.type === 'artifact_result' && record.payload.status === 'acked'
    ? record.payload.manifest : null;
  const frozen = manifest?.snapshot;
  const expectedName = `${sha256(Buffer.from(artifactRef))}.bin`;
  if (manifest?.artifactRef !== artifactRef || !frozen || frozen.fileName !== expectedName
      || frozen.sha256 !== manifest.sha256 || frozen.bytes !== manifest.bytes
      || !Number.isSafeInteger(frozen.bytes) || frozen.bytes < 0) throw new Error('artifact_receipt_unavailable');
  const bytes = readRegular(path.join(snapshotDirectory(store), expectedName));
  if (bytes.length !== frozen.bytes || sha256(bytes) !== frozen.sha256) throw new Error('artifact_snapshot_integrity_failed');
  if (validateBytes !== null) {
    if (typeof validateBytes !== 'function') throw new Error('artifact_validator_invalid');
    validateBytes(bytes);
  }
  return { manifest: structuredClone(manifest), bytes };
}

module.exports = { captureArtifact, resolveArtifact };

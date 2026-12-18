// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function ensurePrivateDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
}

function fsyncDirectory(directory) {
  let fd;
  try {
    fd = fs.openSync(directory, 'r');
    fs.fsyncSync(fd);
  } catch (error) {
    if (!['EINVAL', 'ENOTSUP', 'EBADF'].includes(error.code)) throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function writeAllSync(fd, value) {
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
  let offset = 0;
  while (offset < buffer.length) {
    const written = fs.writeSync(fd, buffer, offset, buffer.length - offset);
    if (written <= 0) throw new Error('compile manifest 写入返回 0 bytes');
    offset += written;
  }
}

function atomicWritePrivate(filePath, content) {
  const directory = path.dirname(filePath);
  ensurePrivateDirectory(directory);
  const temporary = `${filePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  let created = false;
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    created = true;
    try {
      writeAllSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, filePath);
    created = false;
  } catch (error) {
    if (created) {
      try { fs.unlinkSync(temporary); } catch (cleanupError) { error.cleanupError = cleanupError; }
    }
    throw error;
  }
  fs.chmodSync(filePath, 0o600);
  fsyncDirectory(directory);
}

function appendPrivate(filePath, content) {
  ensurePrivateDirectory(path.dirname(filePath));
  const fd = fs.openSync(filePath, 'a', 0o600);
  try {
    writeAllSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(filePath, 0o600);
}

module.exports = { sha256, ensurePrivateDirectory, fsyncDirectory, writeAllSync, atomicWritePrivate,
  appendPrivate };

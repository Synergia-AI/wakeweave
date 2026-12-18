// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { unique, projectionText } = require('./semantic-projection-readout.js');
const { ensurePrivateDirectory } = require('./semantic-memory-store.js');
const path = require('node:path');
const fs = require('node:fs');

function safeFileSegment(value) {
  return String(value || 'unknown')
    .normalize('NFKC')
    .replace(/[^\p{Letter}\p{Number}._-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120) || 'unknown';
}

function markdownForProjection(projection) {
  const supportClaimIds = unique(projection.supportClaimIds);
  const supportEventIds = unique(projection.supportEventIds);
  return [
    '---',
    `projectionId: ${JSON.stringify(projection.projectionId)}`,
    `projectionType: ${JSON.stringify(projection.projectionType)}`,
    `status: ${JSON.stringify(projection.status)}`,
    `createdAt: ${JSON.stringify(projection.createdAt)}`,
    `periodKey: ${JSON.stringify(projection.period?.key || null)}`,
    `packetId: ${JSON.stringify(projection.packetId || null)}`,
    `supportClaimIds: ${JSON.stringify(supportClaimIds)}`,
    `supportEventIds: ${JSON.stringify(supportEventIds)}`,
    'editableVia: memory service HumanPatch',
    '---',
    '',
    `# ${projection.title}`,
    '',
    projectionText(projection) || '（本投影没有通过核验的持久语义句。）',
    '',
  ].join('\n');
}

function atomicWritePrivateText(filePath, text) {
  ensurePrivateDirectory(path.dirname(filePath));
  const temporary = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temporary, filePath);
  fs.chmodSync(filePath, 0o600);
  let directoryFd;
  try {
    directoryFd = fs.openSync(path.dirname(filePath), 'r');
    fs.fsyncSync(directoryFd);
  } catch (error) {
    if (!['EINVAL', 'ENOTSUP', 'EBADF'].includes(error.code)) throw error;
  } finally {
    if (directoryFd !== undefined) fs.closeSync(directoryFd);
  }
}

module.exports = { safeFileSegment, markdownForProjection, atomicWritePrivateText };

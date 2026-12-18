// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { parseCommand, sameValues } = require('../../../core/durable/source-revision-json.js');
const path = require('node:path');
const { withdrawalProof, commandRecords, commandHistory,
  commandError } = require('./event-card-command-proof');
const { appendIndexLine } = require('./event-card-index-io');
const { extractCardSummary } = require('./event-card-format');

// 内部撤回用条件写入。可信宿主须在调用前校验本人对这份收据的授权，载荷字段和哈希本身不授予权限。
// 此方法不增加读取器、套接字或公开入口。
function appendVerifiedSourceWithdrawal(ports, text) {
  const command = parseCommand(text);
  const proof = withdrawalProof(command);
  return JSON.stringify(ports._withIndexLock(() => {
    const records = commandRecords(ports.indexFile);
    const original = command.record;
    const history = commandHistory(records, original.eventId);
    const head = history.at(-1);
    const file = path.resolve(ports.cardDir, `${original.eventId}.md`);
    if (path.dirname(file) !== ports.cardDir || original.eventId.includes('/') || original.eventId.includes('\\')
        || original.eventId.includes('\0')) throw commandError('SOURCE_REVISION_PATH_INVALID');
    const matches = records.filter((row) => row.type === 'event-card'
      && row.sourceWithdrawalCommand?.withdrawalId === proof.withdrawalId);
    const origins = matches.filter((row) => sameValues(row.revision,
      row.sourceWithdrawalCommand.appliedRevision));
    if (matches.length) {
      const applied = origins[0];
      if (origins.length !== 1 || applied.eventId !== original.eventId
          || !sameValues(applied.sourceWithdrawalCommand, proof)
          || !sameValues(applied, { ...original, status: 'superseded', revision: proof.appliedRevision,
            supersedes: `${original.eventId}@r${original.revision}`, createdAt: applied.createdAt,
            sourceWithdrawalCommand: proof })
          || !sameValues(history.find((row) => row.revision === original.revision), original)) {
        throw commandError('SOURCE_WITHDRAWAL_COMMAND_CONFLICT');
      }
      if (head?.revision === applied.revision) ports._materialize(applied);
      ports._materializePendingIssues();
      return applied;
    }
    if (!head || !sameValues(head, original)) throw commandError('SOURCE_REVISION_STALE');
    const record = { ...head, status: 'superseded', revision: proof.appliedRevision,
      supersedes: `${head.eventId}@r${head.revision}`, createdAt: new Date(ports.now()).toISOString(),
      sourceWithdrawalCommand: proof };
    appendIndexLine(ports.indexFile, `${JSON.stringify(record)}\n`);
    ports._materialize(record);
    ports._materializePendingIssues();
    return record;
  }));
}

function appendVerifiedSourceCommand(ports, command, proof) {
  return ports._withIndexLock(() => {
    const records = commandRecords(ports.indexFile);
    const original = command.record;
    const history = commandHistory(records, original.eventId);
    const head = history.at(-1);
    const file = path.resolve(ports.cardDir, `${original.eventId}.md`);
    if (path.dirname(file) !== ports.cardDir || original.eventId.includes('\\')
        || original.eventId.includes('\0')) throw commandError('SOURCE_REVISION_PATH_INVALID');
    const matches = records.filter((r) => r.type === 'event-card'
      && r.sourceRevisionCommand?.receiptId === proof.receiptId);
    // Retiring an event copies its provenance. Only the applied revision is
    // the original command ACK, never the later copy on a retirement row.
    const origins = matches.filter((r) => r.revision === r.sourceRevisionCommand.appliedRevision);
    if (matches.length) {
      const applied = origins[0];
      if (origins.length !== 1 || applied.eventId !== original.eventId
          || !sameValues(applied.sourceRevisionCommand, proof)
          || !sameValues(applied, { ...original, revision: proof.appliedRevision,
            supersedes: `${original.eventId}@r${original.revision}`, content: command.content,
            contentSha256: proof.contentSha256, summary: extractCardSummary(command.content),
            createdAt: applied.createdAt, sourceRevisionCommand: proof })
          || !sameValues(history.find((r) => r.revision === original.revision), original)) {
        throw commandError('SOURCE_REVISION_COMMAND_CONFLICT');
      }
      // A retry repairs only the current view. A historical ACK must not
      // overwrite a newer head or resurrect a subsequently retired event.
      if (head?.revision === applied.revision) ports._materialize(applied);
      return applied;
    }
    if (!head || !sameValues(head, original)) throw commandError('SOURCE_REVISION_STALE');
    const record = {
      ...head, revision: proof.appliedRevision,
      supersedes: `${head.eventId}@r${head.revision}`,
      content: command.content, contentSha256: proof.contentSha256,
      summary: extractCardSummary(command.content), createdAt: new Date(ports.now()).toISOString(),
      sourceRevisionCommand: proof,
    };
    appendIndexLine(ports.indexFile, `${JSON.stringify(record)}\n`);
    ports._materialize(record);
    return record;
  });
}

module.exports = { appendVerifiedSourceWithdrawal, appendVerifiedSourceCommand };

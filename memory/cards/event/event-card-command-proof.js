// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../../core/contracts/runtime-identity.cjs');

const fs = require('node:fs');
const { parseEventRecord } = require('../../../core/durable/source-revision-json.js');
const { isDeepStrictEqual } = require('node:util');
const { sha256, CARD_SCHEMA_VERSION } = require('./event-card-format');

const SHA256 = /^[a-f0-9]{64}$/;

function commandError(code) { return Object.assign(new Error(code), { code }); }

// Ordinary historical reads keep their existing tolerant contract. A command
// must not append through an ambiguous/torn index or silently repair history.
function commandRecords(file) {
  let bytes;
  try { bytes = fs.readFileSync(file); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const invalid = () => commandError('SOURCE_REVISION_INDEX_INVALID');
  if ((bytes.length && bytes[bytes.length - 1] !== 0x0a)
      || !Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes)) throw invalid();
  const records = [];
  for (const line of bytes.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    let record;
    try { record = parseEventRecord(line); } catch (error) {
      if (error.code === 'SOURCE_REVISION_JSON_RUNTIME_UNAVAILABLE') throw error;
      throw invalid();
    }
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw invalid();
    records.push(record);
  }
  return records;
}

function commandHistory(records, eventId) {
  const history = records.filter((r) => r.type === 'event-card' && r.eventId === eventId);
  let prior = null;
  for (const r of history) {
    if (!Number.isSafeInteger(r.revision) || r.revision !== (prior ? prior.revision + 1 : 1)
        || r.supersedes !== (prior ? `${eventId}@r${prior.revision}` : null)
        || typeof r.content !== 'string' || sha256(r.content) !== r.contentSha256) {
      throw commandError('SOURCE_REVISION_INDEX_INVALID');
    }
    prior = r;
  }
  return history;
}

function losslessNumbers(value) {
  // JSON IDs/unknown metadata may come from a non-JS producer. Refuse a
  // command that JS cannot faithfully represent instead of rounding its data.
  if (typeof value === 'number') return Number.isFinite(value)
    && (!Number.isInteger(value) || Number.isSafeInteger(value));
  if (!value || typeof value !== 'object') return true;
  return Object.values(value).every(losslessNumbers);
}

function commandProof(command, { lossless = false } = {}) {
  const { record, expected_binding: binding, content, receipt_id: receiptId, reviewer_ref: reviewerRef } = command || {};
  if (!record || record.type !== 'event-card' || record.schema !== CARD_SCHEMA_VERSION
      || (!lossless && !losslessNumbers(record))
      || typeof record.eventId !== 'string' || !record.eventId
      || !Number.isSafeInteger(record.revision) || record.revision < 1
      || !Number.isSafeInteger(record.revision + 1)
      || typeof record.content !== 'string' || !record.content.trim()
      || !binding || !isDeepStrictEqual(Object.keys(binding).sort(), ['content_sha256', 'metadata_sha256', 'record_sha256'])
      || !Object.values(binding).every((value) => typeof value === 'string' && SHA256.test(value))
      || sha256(record.content) !== record.contentSha256 || record.contentSha256 !== binding.content_sha256
      || typeof content !== 'string' || !content.trim()
      || typeof receiptId !== 'string' || !/^[a-f0-9]{32}$/.test(receiptId)
      || typeof reviewerRef !== 'string' || !reviewerRef.trim()
      || !Array.isArray(record.dayKeys) || !Array.isArray(record.participants)) {
    throw commandError('SOURCE_REVISION_BINDING_INVALID');
  }
  const contentSha256 = sha256(content);
  const reviewerSha256 = sha256(reviewerRef);
  // record/metadata SHA use the parent's Python canonicalization. Do not guess
  // those bytes with JS JSON.stringify (floats/Unicode ordering differ).
  return {
    protocol: 'source-revision-command-v1', receiptId,
    recordSha256: binding.record_sha256, metadataSha256: binding.metadata_sha256,
    originalContentSha256: binding.content_sha256, contentSha256, reviewerSha256,
    requestSha256: sha256(['source-revision-command-v1', binding.record_sha256,
      contentSha256, receiptId, reviewerSha256].join('\n')),
    appliedRevision: record.revision + 1,
  };
}

function withdrawalProof(command) {
  const keys = ['expected_binding', 'memory_id', 'protocol', 'record', 'withdrawal_id'];
  if (!command || !isDeepStrictEqual(Object.keys(command).sort(), keys)
      || command.protocol !== 'source-withdrawal-command-v1'
      || typeof command.withdrawal_id !== 'string' || !SHA256.test(command.withdrawal_id)
      || typeof command.memory_id !== 'string' || !/^[1-9]\d{0,18}$/.test(command.memory_id)
      || BigInt(command.memory_id) > 9223372036854775807n
      || !['open', 'closed'].includes(command.record?.status)) {
    throw commandError('SOURCE_WITHDRAWAL_BINDING_INVALID');
  }
  // Reuse exact record/content binding checks, not the repair command protocol.
  commandProof({ record: command.record, expected_binding: command.expected_binding,
    content: command.record.content, receipt_id: command.withdrawal_id.slice(0, 32),
    reviewer_ref: runtimeName('ownerReviewRef') }, { lossless: true });
  const binding = command.expected_binding;
  return {
    protocol: command.protocol, withdrawalId: command.withdrawal_id, memoryId: command.memory_id,
    recordSha256: binding.record_sha256, metadataSha256: binding.metadata_sha256,
    originalContentSha256: binding.content_sha256,
    requestSha256: sha256([command.protocol, binding.record_sha256, binding.metadata_sha256,
      binding.content_sha256, command.withdrawal_id, command.memory_id].join('\n')),
    appliedRevision: command.record.revision + 1,
  };
}

module.exports = { commandError, commandRecords, commandHistory, commandProof, withdrawalProof };

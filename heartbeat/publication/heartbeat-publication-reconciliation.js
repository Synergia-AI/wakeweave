// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { createHash } = require('node:crypto');
const legacyTypes = new Set(['bridge_publication_plan', 'bridge_publication_attempt', 'bridge_publication_result',
  'bridge_publication_complete', 'bridge_publication_deferred', 'bridge_publication_engine_recorded']);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function verifyOriginals(originals) {
  if (!Array.isArray(originals) || !originals.length) throw new Error('publication_legacy_snapshot_missing');
  let previousHash = null;
  const ids = new Set();
  for (const [index, record] of originals.entries()) {
    const { hash: digest, ...body } = record || {};
    if (record?.version !== 1 || record.seq !== index + 1 || record.previousHash !== previousHash
        || typeof record.id !== 'string' || !record.id || ids.has(record.id)
        || typeof record.type !== 'string' || !record.type || record.payload === undefined
        || !Number.isSafeInteger(record.at) || record.at < 0 || digest !== hash(body)) {
      throw new Error('publication_legacy_snapshot_integrity');
    }
    ids.add(record.id); previousHash = digest;
  }
}
function importedRecords(prefix, originals) {
  verifyOriginals(originals);
  const { nextRecord } = require('./heartbeat-publication-records');
  const scope = prefix.filter(record => record.type === 'bridge_publication_adopted')
    .flatMap(record => record.payload.plan.effectIds);
  const records = [...prefix], known = new Map(prefix.map(record => [record.id, record]));
  for (const original of originals) if (legacyTypes.has(original.type)) {
    const p = original.payload;
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('publication_legacy_snapshot_integrity');
    if (scope.some(id => p.effectId === id || typeof p.partId === 'string' && p.partId.startsWith(`${id}:part:`))) {
      throw new Error('publication_legacy_scope_overlap');
    }
    const prior = known.get(original.id);
    if (prior) {
      if (prior.type !== original.type || prior.at !== original.at || JSON.stringify(prior.payload) !== JSON.stringify(p)) {
        throw new Error('publication_legacy_identity_conflict');
      }
      continue;
    }
    const next = nextRecord(records, original.type, p, original.id, original.at);
    records.push(next); known.set(next.id, next);
  }
  return records.slice(prefix.length);
}
function buildReconciliation(prefix, originals) {
  const records = importedRecords(prefix, originals);
  const proof = { version: 1, nativePrefixSeq: prefix.length, nativePrefixHash: prefix.at(-1)?.hash ?? null,
    originals: structuredClone(originals) };
  proof.proofHash = hash(proof);
  return { records, proof };
}
function validateReconciliation(proof, records) {
  const { proofHash, ...body } = proof || {};
  if (body.version !== 1 || !Number.isSafeInteger(body.nativePrefixSeq) || body.nativePrefixSeq <= 0
      || body.nativePrefixSeq > records.length || proofHash !== hash(body)
      || Object.keys(body).some(key => !['version', 'nativePrefixSeq', 'nativePrefixHash', 'originals'].includes(key))) {
    throw new Error('publication_legacy_reconciliation_invalid');
  }
  const prefix = records.slice(0, body.nativePrefixSeq);
  if (prefix.at(-1)?.hash !== body.nativePrefixHash) throw new Error('publication_legacy_reconciliation_invalid');
  const imported = importedRecords(prefix, body.originals);
  if (JSON.stringify(records.slice(body.nativePrefixSeq, body.nativePrefixSeq + imported.length)) !== JSON.stringify(imported)) {
    throw new Error('publication_legacy_reconciliation_incomplete');
  }
  return imported.length;
}
module.exports = { buildReconciliation, validateReconciliation };

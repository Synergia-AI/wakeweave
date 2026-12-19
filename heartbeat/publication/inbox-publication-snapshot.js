// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { PublicationByteWindow, scanPublicationArray, prefix } = require('./publication-byte-window');
const { PublicationIndex, PublicationPositions } = require('./inbox-publication-index');
const { PublicationWriter, inlineLimit } = require('./publication-blocks');
const { validateReadyScope, validatePublicationRecord, isNewPublication } = require('./heartbeat-inbox-publication');

const prefixBytes = Buffer.from(prefix);
function restorePublicationSnapshot(window, heartbeat) {
  if (heartbeat.heartbeatPublicationReady || heartbeat.publications.length || heartbeat.pendingBlocks) return false;
  let pending;
  let invalid = false;
  const entry = scanPublicationArray(window, (record, bytes) => {
    // 整行都是事务。即使某条语义失效也继续解码，坏 JSON 仍归收件账的坏行策略。
    if (!invalid) {
      try {
        if (!pending) {
          pending = new PublicationIndex();
          if (window.blocks) pending.positions.setBlocks(window.blocks, Infinity, 0);
        }
        validatePublicationRecord(record, heartbeat.heartbeatPublicationOrigins);
        const prior = pending.ids.get(record.id);
        if (isNewPublication(record, prior, pending.length + 1, pending.lastHash)) {
          pending.add(record, { file: window.file, offset: window.offset, bytes });
        }
      } catch (_) { invalid = true; }
    }
  });
  if (!entry) return false;
  pending ??= new PublicationIndex();
  if (window.blocks) pending.positions.packedCount = pending.length;
  try {
    validateReadyScope(entry, pending.types.has('bridge_publication_adopted'));
    if (entry.heartbeatPublicationReconciliation !== undefined) {
      require('./heartbeat-publication-reconciliation').validateReconciliation(entry.heartbeatPublicationReconciliation, {
        length: pending.length,
        slice: (start, end) => Array.from({ length: Math.min(end, pending.length) - start }, (_, i) => pending.copy(start + i)),
      });
    }
  } catch (_) { invalid = true; }
  if (invalid) heartbeat.heartbeatPublicationUnavailable = true;
  else {
    heartbeat.publications = pending;
    heartbeat.heartbeatPublicationReady = true;
    heartbeat.heartbeatPublicationLegacyPending = entry.heartbeatPublicationLegacyPending === true;
    heartbeat.heartbeatPublicationReconciliation = entry.heartbeatPublicationReconciliation ?? null;
    if (!window.blocks && window.length > inlineLimit) heartbeat.needsMigration = true;
  }
  return true;
}

// 普通 JSON 已由调用方完整解析。按顶层成员寻找实际值，允许转义键、重复键和旧排版。
function skipSpace(raw, pos) {
  while ([9, 10, 13, 32].includes(raw[pos])) pos++;
  return pos;
}
function valueEnd(raw, start) {
  let depth = 0, string = false;
  for (let pos = start; pos < raw.length; pos++) {
    const byte = raw[pos];
    if (string) {
      if (byte === 92) pos++;
      else if (byte === 34) {
        string = false;
        if (!depth) return pos + 1;
      }
    } else if (byte === 34) string = true;
    else if (byte === 123 || byte === 91) depth++;
    else if (byte === 125 || byte === 93) {
      if (!depth) return pos;
      if (!--depth) return pos + 1;
    } else if (!depth && byte === 44) return pos;
  }
  return raw.length;
}
function publicationLocations(entry, source) {
  if (!source || !entry.heartbeatPublication && !Array.isArray(entry.heartbeatPublications)) return;
  const { raw, file, offset } = source;
  const single = entry.state === 'heartbeat-publication-event';
  const key = single ? 'heartbeatPublication' : 'heartbeatPublications';
  let pos = skipSpace(raw, skipSpace(raw, 0) + 1), start;
  while (raw[pos] === 34) {
    const end = valueEnd(raw, pos);
    const name = JSON.parse(raw.toString('utf8', pos, end));
    pos = skipSpace(raw, skipSpace(raw, end) + 1);
    if (name === key) start = pos;
    pos = skipSpace(raw, valueEnd(raw, pos));
    if (raw[pos] !== 44) break;
    pos = skipSpace(raw, pos + 1);
  }
  if (start === undefined) return;
  const locations = new Map();
  pos = single ? start : skipSpace(raw, start + 1);
  for (const record of single ? [entry.heartbeatPublication] : entry.heartbeatPublications) {
    const end = valueEnd(raw, pos);
    locations.set(record, { file, offset: offset + pos, bytes: raw.subarray(pos, end) });
    pos = skipSpace(raw, skipSpace(raw, end) + 1);
  }
  return locations;
}

// 提前算好新位置，只有原子替换成功后才能切换活索引；失败时旧位置仍可用。
function encodePublicationSnapshot(entry, file, offset, records, appendLine, initial) {
  const writer = new PublicationWriter(offset, appendLine);
  const positions = initial?.positions ?? new PublicationPositions();
  writer.write(entry.at ? Buffer.from('{"at":' + JSON.stringify(entry.at) + ',' + prefix.slice(1)) : prefixBytes);
  const comma = Buffer.from(',');
  let slot = 0;
  for (const record of records) {
    if (slot) writer.write(comma);
    const bytes = Buffer.from(JSON.stringify(record));
    const start = offset + writer.length;
    if (initial) initial.add(record, { file, offset: start, bytes });
    else positions.locate(slot, file, start, bytes);
    slot++;
    writer.write(bytes);
  }
  const { heartbeatPublicationLegacyPending, heartbeatPublicationReconciliation } = entry;
  const suffix = JSON.stringify({ heartbeatPublicationLegacyPending, heartbeatPublicationReconciliation });
  writer.write(Buffer.from(suffix === '{}' ? ']}' : '],' + suffix.slice(1)));
  const blocks = writer.end();
  if (blocks) positions.setBlocks(blocks, slot, offset);
  return positions;
}

module.exports = { PublicationByteWindow, restorePublicationSnapshot, encodePublicationSnapshot, publicationLocations };

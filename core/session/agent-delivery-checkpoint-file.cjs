// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const CHECKPOINT_FILE = '.agent-notification-checkpoint.json';
const RETAINED_EVENTS = 1000;
const EMPTY_BOUNDARY = Object.freeze({ eventId: 0, witness: null });
const MANUAL_TEMP_SUFFIX = '.manual-original';
const ledgerPath = eventLog => path.join(path.dirname(eventLog), CHECKPOINT_FILE + '.ledger');
const outboxPath = eventLog => path.join(path.dirname(eventLog), CHECKPOINT_FILE + '.outbox');

function validEventId(id) {
  return Number.isSafeInteger(id) && id > 0;
}

function witness(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function validLedgerId(value) {
  return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
}

function validBoundary(row) {
  return row?.eventId === 0 ? row.witness === null
    : validEventId(row?.eventId) && typeof row.witness === 'string' && /^[a-f0-9]{64}$/.test(row.witness);
}

const identity = row => `${row.ledgerId ?? '-'}:${row.eventId}:${row.witness}`;
const validIdentity = row => validBoundary(row) && validEventId(row.eventId)
  && (row.ledgerId == null || validLedgerId(row.ledgerId));

function optionalRead(file) {
  return fs.promises.readFile(file, 'utf8').catch(error => {
    // 枚举或改名期间的短暂无件不能把已存在的回执、审计或原件当成空盘。
    if (error.code === 'ENOENT' && !fs.lstatSync(file, { throwIfNoEntry: false })) return null;
    throw error;
  });
}

function parseLedger(payload, eventId = Infinity, { strict = false } = {}) {
  const rows = new Map();
  let first = 0, last = 0, boundary = EMPTY_BOUNDARY;
  if (payload === null) return { rows, first, last, boundary };
  const lines = payload.split('\n');
  const tail = lines.pop();
  if (strict && tail) throw new Error('观察账尾行不完整');
  for (const raw of lines) {
    let msg;
    try { msg = JSON.parse(raw); } catch (error) {
      if (strict) throw new Error('观察账记录无法解码');
      continue;
    }
    const id = msg?.eventId;
    if (!validEventId(id)) {
      if (strict) throw new Error('观察账编号无效');
      continue;
    }
    if (strict && rows.has(id) && rows.get(id).raw !== raw) {
      throw new Error(`观察账原文冲突 event=${id}`);
    }
    first = first ? Math.min(first, id) : id;
    last = Math.max(last, id);
    const row = { eventId: id, witness: witness(raw), raw, msg };
    rows.set(id, row);
    if (id <= eventId && id > boundary.eventId) boundary = { eventId: id, witness: row.witness };
  }
  return { rows, first, last, boundary };
}

function hasObservationHistory(state) {
  return Boolean(state && (state.eventId || state.receipts.length || state.protectedReceipts?.length
    || state.pending?.length || state.damagedOriginals?.length));
}

// 即使原件尚未回收或后来又出现，也不能把丢失的回执当作首次连接。
function checkpointMissing(file, ledger, outbox) {
  const marker = file + '.established';
  const info = fs.lstatSync(marker, { throwIfNoEntry: false });
  if (info) {
    if (!info.isFile()) return true;
    const proofText = fs.readFileSync(marker, 'utf8');
    if (proofText === 'empty ' + readLedgerId(file) + '\n') return false;
    const first = /^first ([a-f0-9-]{36}) ([a-f0-9]{64})\n$/.exec(proofText);
    if (!first || first[1] !== readLedgerId(file)) return true;
    const proof = ledger?.rows.get(1) ?? outbox.find(row => row.ledgerId === first[1] && row.eventId === 1);
    return proof?.witness !== first[2];
  }
  if (!fs.lstatSync(file + '.ledger', { throwIfNoEntry: false })) return false;
  if (!ledger) return true;
  const originals = new Set(outbox.map(identity));
  const ledgerId = readLedgerId(file);
  for (const row of ledger.rows.values()) {
    if (row.msg.type === 'notify' && !originals.has(identity({ ...row, ledgerId }))) return true;
  }
  return false;
}

function readLedger(file, eventId) {
  try { return parseLedger(fs.readFileSync(file, 'utf8'), eventId); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return parseLedger(null);
  }
}

function readBoundary(file, eventId) {
  const { first, last, boundary } = readLedger(file, eventId);
  return { first, last, boundary };
}

function decodeCheckpoint(payload) {
  if (payload === null) return null;
  let row;
  try { row = JSON.parse(payload); }
  catch { throw new Error('无效的通知检查点'); }
  const receipts = Array.isArray(row?.receipts) && row.receipts.length <= RETAINED_EVENTS;
  const validV1 = row?.version === 1 && receipts
    && row.receipts.every(receipt => validBoundary(receipt) && receipt.eventId > row.eventId);
  const validV2 = row?.version === 2 && receipts && (row.ledgerId === null || validLedgerId(row.ledgerId))
    && row.receipts.every(validIdentity) && Array.isArray(row.pending) && row.pending.every(validPending)
    && (row.damagedOriginals === undefined
      || (Array.isArray(row.damagedOriginals) && row.damagedOriginals.every(validIdentity)))
    && (row.seedInventoryDigest === undefined || (typeof row.seedInventoryDigest === 'string'
      && /^[a-f0-9]{64}$/.test(row.seedInventoryDigest)))
    && (row.protectedReceipts === undefined
      || (Array.isArray(row.protectedReceipts) && row.protectedReceipts.every(validIdentity)));
  if (!validBoundary(row) || !(validV1 || validV2)) throw new Error('无效的通知检查点');
  return row;
}

function validPending(row) {
  // 失败起点由调度逐条核对，保留原值以便单独转人工。
  if (!validIdentity(row) || typeof row.raw !== 'string' || witness(row.raw) !== row.witness
      || !['pending', 'sending', 'manual', 'confirmed', 'resolved'].includes(row.state)
      || !Number.isSafeInteger(row.attempts) || row.attempts < 0 || !Number.isFinite(row.nextAt)) return false;
  try {
    const msg = JSON.parse(row.raw);
    return msg?.type === 'notify' && msg.eventId === row.eventId && typeof msg.text === 'string';
  } catch (_) { return false; }
}

function readCheckpoint(file) {
  try { return decodeCheckpoint(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function syncDirectory(folder) {
  const dir = await fs.promises.open(folder, 'r');
  try { await dir.sync(); } finally { await dir.close(); }
}

async function publishFile(file, body, { exclusive = false, signal, beforePublish } = {}) {
  const temp = `${file}.tmp-${randomUUID()}`;
  signal?.throwIfAborted();
  const fd = await fs.promises.open(temp, 'wx', 0o600);
  let hasTemp = true;
  let published = false;
  try {
    try {
      await fd.writeFile(body);
      await fd.sync();
    } finally { await fd.close(); }
    if (beforePublish) await beforePublish();
    signal?.throwIfAborted();
    if (exclusive) await fs.promises.link(temp, file);
    else {
      await fs.promises.rename(temp, file);
      hasTemp = false;
    }
    published = true;
    if (exclusive) {
      await fs.promises.unlink(temp);
      hasTemp = false;
    }
    await syncDirectory(path.dirname(file));
  } catch (error) {
    if (published) error.published = true;
    throw error;
  } finally {
    if (hasTemp) await fs.promises.unlink(temp).catch(() => {});
  }
}

function readLedgerId(eventLog) {
  let id;
  try { id = fs.readFileSync(ledgerPath(eventLog), 'utf8').trim(); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!validLedgerId(id)) throw new Error('通知账代档无效');
  return id;
}

function outboxName(row) {
  return identity(row).replaceAll(':', '.') + '.json';
}

function parseOutboxName(name) {
  const match = /^([a-f0-9-]+)\.(\d+)\.([a-f0-9]{64})\.json$/.exec(name);
  if (!match) return null;
  const [, ledgerId, number, proof] = match;
  const row = { ledgerId, eventId: Number(number), witness: proof };
  return validLedgerId(ledgerId) && validEventId(row.eventId) && outboxName(row) === name ? row : null;
}

function decodeOutbox(raw, name) {
  let data;
  try {
    if (Buffer.isBuffer(raw) && !require('node:buffer').isUtf8(raw)) throw new Error();
    data = JSON.parse(raw);
  }
  catch { throw new Error('通知待交接档无法解码'); }
  const row = { ...data, state: 'pending', attempts: 0, nextAt: 0, fromOutbox: true };
  if (!validPending(row) || !validLedgerId(row.ledgerId) || outboxName(row) !== name) {
    throw new Error('通知待交接档无效');
  }
  return row;
}

async function readOutbox(eventLog, { onIssue, preserve = false, onRead, wasRemoved } = {}) {
  const folder = outboxPath(eventLog);
  let filenames;
  try { filenames = await fs.promises.readdir(folder); }
  catch (error) {
    if (error.code === 'ENOENT' && !fs.lstatSync(folder, { throwIfNoEntry: false })) return [];
    throw error;
  }
  const rows = [];
  for (const file of filenames.sort()) {
    const id = parseOutboxName(file);
    if (!id) {
      if (onIssue && file.endsWith(MANUAL_TEMP_SUFFIX)) {
        const original = parseOutboxName(file.split('.tmp-')[0]);
        if (original) onIssue({ ...original, reason: `引擎暂存原件公布失败：${file}`, retained: true });
      }
      continue;
    }
    const source = path.join(folder, file);
    let raw;
    try {
      raw = await fs.promises.readFile(source).catch(error => {
        if (error.code === 'ENOENT' && !fs.lstatSync(source, { throwIfNoEntry: false })) return null;
        throw error;
      });
      if (raw === null) {
        if (onRead) throw new Error('冻结期间待交接档已变化');
        if (wasRemoved && await wasRemoved(id)) continue;
        onIssue?.({ ...id, reason: '已枚举的交接原件暂时缺席', retained: false });
        continue;
      }
      const row = decodeOutbox(raw, file);
      onRead?.(file, raw);
      rows.push(row);
    } catch (error) {
      if (!onIssue) throw error;
      let retained = false;
      if (preserve && error.code !== 'ENOENT') {
        try {
          await preserveBad(source);
          retained = true;
        } catch (_) { retained = false; }
      }
      onIssue({ ...id, file, size: raw?.length, sha256: raw && witness(raw),
        reason: raw ? '交接档解码或校验失败' : '交接档读取失败', retained });
    }
  }
  return rows.sort((a, b) => a.eventId - b.eventId);
}

// 坏件保全只认与正式名同 inode 或同字节的副本；保全名被别的字节占着就另起唯一名。
async function preserveBad(source) {
  const target = source + '.unreadable-original';
  try { await fs.promises.link(source, target); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!await sameContent(source, target)) await fs.promises.link(source, `${source}.unreadable-${randomUUID()}`);
  }
  await syncDirectory(path.dirname(source));
}

async function sameContent(left, right) {
  const [a, b] = await Promise.all([fs.promises.stat(left), fs.promises.stat(right)]);
  if (a.dev === b.dev && a.ino === b.ino) return true;
  return (await fs.promises.readFile(left)).equals(await fs.promises.readFile(right));
}

// 回收前复核正式名：坏件先有可核对的保全副本才删，保全不了就留着正式名，按清理退避重试。
async function preserveBeforeRemoval(source) {
  const raw = await optionalRead(source);
  if (raw === null) return;
  try {
    return decodeOutbox(raw, path.basename(source));
  } catch (_) { await preserveBad(source); }
}

async function removeOutbox(eventLog, rows, onIssue, beforeRemoval, trackRemoval) {
  if (!rows.length) return [];
  const folder = outboxPath(eventLog);
  const removed = [];
  for (const row of rows) {
    const source = path.join(folder, outboxName(row));
    try {
      const verified = await preserveBeforeRemoval(source);
      if (verified) await beforeRemoval?.(row);
      const removal = fs.promises.unlink(source);
      if (verified && row.state === 'confirmed') trackRemoval?.(row, removal);
      await removal;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        onIssue(row, error);
        continue;
      }
    }
    removed.push(row);
  }
  try { await syncDirectory(folder); }
  catch (error) {
    if (error.code !== 'ENOENT') {
      for (const row of removed) onIssue(row, error);
      return [];
    }
  }
  return removed;
}

async function preserveCheckpoint(file) {
  try { await fs.promises.link(file, file + '.unreadable-' + randomUUID()); }
  catch (failure) { if (failure.code !== 'ENOENT') throw failure; }
  await syncDirectory(path.dirname(file));
}

async function cleanTemps(file) {
  for (const name of await fs.promises.readdir(path.dirname(file))) {
    if (name.startsWith(path.basename(file) + '.tmp-')) await fs.promises.unlink(path.join(path.dirname(file), name));
  }
}

module.exports = { CHECKPOINT_FILE, RETAINED_EVENTS, EMPTY_BOUNDARY, MANUAL_TEMP_SUFFIX, identity, validEventId, validLedgerId,
  witness, ledgerPath, outboxPath, outboxName, readBoundary, readLedger, readLedgerId, optionalRead,
  parseLedger, checkpointMissing, hasObservationHistory, decodeCheckpoint, readCheckpoint, publishFile, syncDirectory,
  readOutbox, parseOutboxName, decodeOutbox, removeOutbox, cleanTemps, preserveCheckpoint };

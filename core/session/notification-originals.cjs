// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { CHECKPOINT_FILE, decodeOutbox, identity, outboxName, outboxPath, parseLedger,
  hasObservationHistory, readCheckpoint, readLedgerId } = require('./agent-delivery-checkpoint-file.cjs');

// 每次裁剪或清点重新取证。连续末号不能代替逐件回执，正式名也必须读到匹配正文。
function originalCheck(eventLog, state = readCheckpoint(path.join(path.dirname(eventLog), CHECKPOINT_FILE))) {
  const ledgerId = readLedgerId(eventLog);
  const saved = new Set([...(state?.pending ?? []), ...(state?.receipts ?? []),
    ...(state?.protectedReceipts ?? [])].map(identity));
  return row => {
    const id = { ledgerId, eventId: row.eventId, witness: row.witness };
    const key = identity(id);
    if (ledgerId && saved.has(key)) return null;
    if (ledgerId) {
      const name = outboxName(id);
      try {
        const file = path.join(outboxPath(eventLog), name);
        if (decodeOutbox(fs.readFileSync(file, 'utf8'), name).raw === row.raw) return null;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    return key;
  };
}

function readObservation(eventLog, state, through = Infinity) {
  const ledgerId = readLedgerId(eventLog);
  if (state?.ledgerId && ledgerId !== state.ledgerId) throw new Error('通知账代缺失或不符');
  let bytes;
  try { bytes = fs.readFileSync(eventLog, 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT' || fs.lstatSync(eventLog,{ throwIfNoEntry:false })) throw error;
    if (hasObservationHistory(state)) throw new Error('旧检查点仍在，观察账缺席');
    bytes = null;
  }
  const ledger = parseLedger(bytes, through, { strict: true });
  const file = path.join(path.dirname(eventLog), CHECKPOINT_FILE);
  if (!state && (fs.lstatSync(file + '.established', { throwIfNoEntry: false })
      || (ledgerId && ledger.last && fs.lstatSync(file + '.high-water', { throwIfNoEntry: false })))) throw new Error('历史检查点缺失');
  if (state?.eventId && !ledger.last) throw new Error('旧检查点仍在，观察账为空');
  return ledger;
}

function observationOnly(eventLog, state = readCheckpoint(path.join(path.dirname(eventLog), CHECKPOINT_FILE))) {
  const { rows } = readObservation(eventLog, state);
  const check = originalCheck(eventLog, state);
  const result = [];
  for (const row of rows.values()) {
    if (row.msg.type !== 'notify') continue;
    const key = check(row);
    if (key) result.push({ kind: 'observation', key, state: 'waiting', status: '仅存观察账',
      action: '保留原账并核对原文与送达记录，由新版桥按原身份交接，结果不明禁止重发。' });
  }
  return result;
}

module.exports = { originalCheck, observationOnly, readObservation };

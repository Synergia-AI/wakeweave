// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { cardSettlementEffect } = require('../../../core/transport/card-writer-resume.js');
const { fileLines } = require('../../../core/durable/file-lines.js');

const digest = line => createHash('sha256').update(line).digest('hex');

function syncDirectory(file) {
  const descriptor = fs.openSync(path.dirname(file), 'r');
  try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
}

function writeSettledCard(file, entry, result, write) {
  const effect = cardSettlementEffect();
  if (!effect) return write(false);
  effect.bind({ file, digest: digest(JSON.stringify(entry)), result });
  return effect.io(() => {
    const value = write(true);
    syncDirectory(file);
    return value;
  });
}

function runCardSettlementIO(operation) {
  const effect = cardSettlementEffect();
  return effect ? effect.io(operation) : operation();
}

function completeTail(file, original) {
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND);
  try {
    const current = fs.fstatSync(fd);
    if (['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].some(key => current[key] !== original[key])) {
      throw Object.assign(new Error('补写换行前结算目标已变化'), { code: 'EAGAIN' });
    }
    if (fs.writeSync(fd, '\n') !== 1) {
      throw Object.assign(new Error('追加写入未前进'), { code: 'EIO' });
    }
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

function recoverSettledCard(store, todayBriefFile) {
  const effect = cardSettlementEffect();
  const target = effect?.target;
  if (!target) return;
  const { file, result } = target;
  if (file !== store.cardsFile && (result.status !== 'today-brief' || file !== todayBriefFile(result.periodKey))) return;
  const matched = effect.io(() => {
    let descriptor;
    try { descriptor = fs.openSync(file, 'r'); }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    try {
      const original = fs.fstatSync(descriptor);
      // 不接受断在换行前的追加，即使这一行恰好是可解析的 JSON。
      // 原回包和末行原字节都核对后，可以补齐换行并耐久提交。
      for (const { raw, terminated } of fileLines(descriptor, original.size)) {
        if (digest(raw) !== target.digest) continue;
        effect.confirm(target);
        if (terminated) fs.fsyncSync(descriptor);
        else completeTail(file, original);
        syncDirectory(file);
        return raw.toString('utf8');
      }
    } finally { fs.closeSync(descriptor); }
  });
  if (!matched) return;
  if (file === store.cardsFile) effect.io(() => store.recoverSettledCard(JSON.parse(matched)));
  return { ...result, nextWakeAt: target.nextWakeAt, recoveredRelay: true };
}

module.exports = { writeSettledCard, recoverSettledCard, runCardSettlementIO };

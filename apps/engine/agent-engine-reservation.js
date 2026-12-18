// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const fs = require('node:fs');
const { readLedgerId, validLedgerId, witness } = require('../../core/session/agent-delivery-checkpoint-file.cjs');

const RESERVATION_SIZE = 1000;

// 首行始终独立保全段尾。只接受完整的本版预留记录，旧计数、回收后的末号、
// 追加过失败标记或证明损坏时均只可用于续号。段信息随原预留一次写入。
function reservationBytes(first, through, ledgerId) {
  const body = JSON.stringify({ first, through, ledgerId });
  return through + '\n' + body + '\n' + witness(body) + '\n';
}

function reservation(eventLog, first) {
  let ledgerId;
  try { ledgerId = readLedgerId(eventLog); }
  catch (_) { ledgerId = null; }
  const through = Math.min(first + (RESERVATION_SIZE - 1), Number.MAX_SAFE_INTEGER);
  return { first, through, bytes: reservationBytes(first, through, ledgerId) };
}

function readHighWater(file, { strict = false } = {}) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const [head, body] = raw.split('\n', 2);
  const through = Number(head);
  if (!Number.isSafeInteger(through) || through < 0 || !raw.startsWith(through + '\n')) {
    throw new Error('高水位文件格式无效');
  }
  if (body) {
    try {
      const { first, ledgerId } = JSON.parse(body);
      if (validLedgerId(ledgerId) && Number.isSafeInteger(first) && first > 0 && first <= through
          && through === Math.min(first + (RESERVATION_SIZE - 1), Number.MAX_SAFE_INTEGER)
          && raw === reservationBytes(first, through, ledgerId)) return { first, through, ledgerId };
    } catch (_) { /* 段证明残缺，不能作废。 */ }
  }
  if (strict && raw !== through + '\n') throw new Error('高水位段证明不完整');
  return { through };
}

function unusedTail(stored, observation, floor) {
  if (!stored?.ledgerId || !observation || floor > observation.eventId
      || observation.eventId < stored.first || observation.eventId >= stored.through) return;
  return { ledgerId: stored.ledgerId, from: observation.eventId + 1,
    through: stored.through, witness: observation.witness };
}

// 不新建目录项。哪怕只追加了部分字节，读取时也无法再通过完整匹配。
// 满盘等故障下允许原地截去证明，首行预留号始终不动。
function markFailed(file, through, log) {
  try {
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND);
    try {
      fs.writeFileSync(fd, 'failed\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    return true;
  } catch (error) {
    log(`[events] 观察账失败标记写入失败 through=${through}：${diagnosticError(error)}，撤销段证明`);
  }
  try {
    const fd = fs.openSync(file, 'r+');
    try {
      fs.ftruncateSync(fd, String(through).length + 1);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    return true;
  } catch (error) {
    log(`[events] 原地撤销段证明失败 through=${through}：${diagnosticError(error)}，尝试原子替换`);
    return false;
  }
}

module.exports = { reservation, readHighWater, unusedTail, markFailed };

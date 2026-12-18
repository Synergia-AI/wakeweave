// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../contracts/diagnostic-error.cjs');

const { setTimeout: delay } = require('node:timers/promises');
const { identity, removeOutbox } = require('./agent-delivery-checkpoint-file.cjs');

function createOutboxCleanup({ eventLog, log, readLedger, getReceipt, saveProof, trackRemoval, onRemoved }) {
  // 实时帧可能比轮询早完成。回收前已逐字核实正式原件，观察账缺行时先耐久保存见证。
  async function beforeRemoval(row) {
    const receipt = getReceipt(identity(row));
    // 这里已经逐字核过正式件，迟到原件的保护可以交回正常回收流程。
    if (receipt?.awaitingOriginal) delete receipt.awaitingOriginal;
    if (!receipt || (row.fromOutbox && row.state !== 'resolved') || row.outboxProof) return;
    if (!receipt.outboxProof) {
      if ((await readLedger().catch(() => null))?.rows.get(row.eventId)?.witness === row.witness) return;
      receipt.outboxProof = true;
    }
    // 上一轮写盘可能失败，内存标志不能替代正式提交。
    if (!await saveProof()) throw new Error('交接见证未写入');
  }

  const queue = new Map();
  let timer, active, closed, backoff = 0;

  function schedule() {
    if (closed || timer || active || !queue.size) return;
    timer = setTimeout(() => {
      timer = undefined;
      void sweep();
    }, backoff);
    timer.unref();
  }

  function sweep() {
    if (active) return active;
    if (!queue.size) return Promise.resolve();
    const rows = [...queue.values()];
    active = (async () => {
      const removed = await removeOutbox(eventLog, rows, (row, error) => {
        log(`[engine-checkpoint] 已确认原件回收失败 ${identity(row)}：${diagnosticError(error)}`);
      }, beforeRemoval, trackRemoval);
      for (const row of removed) {
        const key = identity(row);
        queue.delete(key);
        onRemoved(row, key);
      }
      backoff = removed.length < rows.length ? Math.min(5000, Math.max(100, backoff * 2)) : 0;
    })().finally(() => { active = undefined; schedule(); });
    return active;
  }

  function add(rows) {
    for (const row of rows) queue.set(identity(row), row);
    schedule();
  }

  async function close(end) {
    closed = true;
    clearTimeout(timer);
    const timerAbort = new AbortController();
    try {
      await Promise.race([sweep(), delay(Math.max(0, end - Date.now()), { signal: timerAbort.signal })]);
    } finally { timerAbort.abort(); }
  }

  return { add, close };
}

module.exports = { createOutboxCleanup };

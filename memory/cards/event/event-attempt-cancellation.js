// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { runtimeName } = require('../../../core/contracts/runtime-identity.cjs');
const { atomicWritePrivate, fsyncDirectory } = require('../../../core/durable/compile-journal-io.js');
const { appendIndexLine } = require('./event-card-index-io.js');

const RECEIPTS = '.event-attempt-stops';
const RECEIPT_NAME = /^[a-f0-9]{64}\.json$/;
const RETRY_MS = 25;
const MISSING_ATTEMPT = 'EVENT_STOP_ATTEMPT_MISSING';
// 留出发日志、释放进程锁和完成停机 Promise 的时间。
const STOP_MARGIN_MS = 100;

function confirm(store, attemptId, createdAt) {
  const rows = store.revisions().filter(row => row?.attemptId === attemptId);
  const attempt = rows.find(row => row.type === 'event-attempt');
  if (!attempt) throw Object.assign(new Error('事件中止票据找不到尝试起始行'), { code: MISSING_ATTEMPT });
  if (rows.some(row => ['event-attempt-cancelled', 'event-attempt-result'].includes(row.type))) return false;
  const row = { ...attempt, type: 'event-attempt-cancelled', createdAt };
  appendIndexLine(store.indexFile, JSON.stringify(row) + '\n');
  return true;
}

function removeReceipt(file) {
  try { fs.unlinkSync(file); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  fsyncDirectory(path.dirname(file));
}

function recoverEventAttemptCancellations(store) {
  const report = { confirmed: 0, unresolved: [] };
  const directory = path.join(store.directory, RECEIPTS);
  let names;
  try { names = fs.readdirSync(directory).filter(name => RECEIPT_NAME.test(name)); }
  catch (error) { if (error.code === 'ENOENT') return report; throw error; }
  for (const name of names) {
    const file = path.join(directory, name);
    const { createdAt } = JSON.parse(fs.readFileSync(file, 'utf8'));
    const attemptId = name.slice(0, -5);
    try { confirm(store, attemptId, createdAt); }
    catch (error) {
      if (error.code !== MISSING_ATTEMPT) throw error;
      report.unresolved.push({ attemptId, reason: error.message });
      store.log(`[event-card] ${diagnosticError(error)} attempt=${attemptId}，保留原票据`);
      continue;
    }
    removeReceipt(file);
    report.confirmed++;
  }
  return report;
}

async function cancelEventAttempt(store, attempt, { deadline = performance.now() } = {}) {
  const { attemptId } = attempt;
  const name = attemptId + '.json';
  if (!RECEIPT_NAME.test(name)) throw new Error('事件中止票据编号无效');
  const createdAt = new Date(store.now()).toISOString();
  const file = path.join(store.directory, RECEIPTS, name);
  let recorded = false;
  for (;;) {
    try {
      store._withIndexLock(() => {
        confirm(store, attemptId, createdAt);
        if (recorded) removeReceipt(file);
      });
      return;
    } catch (error) {
      if (error.code !== runtimeName('instanceLockError')) throw error;
    }
    if (!recorded) {
      // 先独立提交中止票据，索引锁一直被占用时重启也有证据可确认。
      atomicWritePrivate(file, JSON.stringify({ createdAt }) + '\n');
      fsyncDirectory(store.directory);
      recorded = true;
    }
    const remaining = deadline - STOP_MARGIN_MS - performance.now();
    if (remaining <= 0) return;
    await sleep(Math.min(RETRY_MS, remaining));
  }
}

module.exports = { cancelEventAttempt, recoverEventAttemptCancellations };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { addAbortListener } = require('node:events');

// 最长给本地收尾 5 秒，给最短的 60 秒服务停止期限留出 55 秒。
const WORKER_STOP_LIMIT_MS = 5_000;

function requestSignal(timeoutMs, stopSignal) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return stopSignal ? AbortSignal.any([timeout, stopSignal]) : timeout;
}

async function waitForRead(read, signal) {
  if (!signal) return read;
  let subscription;
  const stopped = new Promise((_, reject) => {
    subscription = addAbortListener(signal, () => reject(signal.reason));
  });
  try { return await Promise.race([read, stopped]); }
  finally { subscription[Symbol.dispose](); }
}

async function waitForWorkerStop(task, onDeadline) {
  let timer;
  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      try { resolve(onDeadline?.() ?? false); }
      catch (error) { reject(error); }
    }, WORKER_STOP_LIMIT_MS);
  });
  try { return await Promise.race([Promise.resolve(task).then(() => true), deadline]); }
  finally { clearTimeout(timer); }
}

module.exports = { WORKER_STOP_LIMIT_MS, requestSignal, waitForRead, waitForWorkerStop };

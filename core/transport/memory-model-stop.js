// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { waitForRead, WORKER_STOP_LIMIT_MS } = require('./worker-stop.js');

const scope = new AsyncLocalStorage();

function createMemoryModelStop({ beforeIO } = {}) {
  const controller = new AbortController();
  const { promise: paused, resolve: pause, reject: failPause } = Promise.withResolvers();
  const context = { signal: controller.signal, pause, failPause, beforeIO };
  return {
    run: operation => scope.run(context, operation),
    stop() {
      context.deadline ??= performance.now() + WORKER_STOP_LIMIT_MS;
      controller.abort();
      return paused;
    },
  };
}

function onMemoryModelStop(cleanup) {
  const context = scope.getStore();
  if (!context) return () => {};
  context.cleanup = cleanup;
  return () => { delete context.cleanup; };
}

function runMemoryModelIO(operation, requestSignal) {
  const context = scope.getStore();
  if (!context) return operation(requestSignal);
  context.beforeIO?.();
  const { signal, pause } = context;
  const combined = requestSignal ? AbortSignal.any([signal, requestSignal]) : signal;
  return (async () => {
    try {
      signal.throwIfAborted();
      const value = await waitForRead(operation(combined), signal);
      signal.throwIfAborted();
      return value;
    } catch (error) {
      if (!signal.aborted) throw error;
      // 生产 worker 会归还租约并退出进程。停在网络边界，避免把停机交给上层
      // 的换档、折叠机械降级、核验重试或卡片失败记录。
      try {
        context.cleanupTask ??= context.cleanup?.(context.deadline);
        await context.cleanupTask;
        pause();
      } catch (cleanupError) {
        context.failPause(cleanupError);
      }
      return new Promise(() => {});
    }
  })();
}

module.exports = { createMemoryModelStop, onMemoryModelStop, runMemoryModelIO };

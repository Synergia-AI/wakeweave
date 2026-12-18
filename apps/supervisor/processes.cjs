// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { createInterface } = require('node:readline');

function supervise({ name, launch, log = console.log, now = Date.now,
  schedule = setTimeout, cancel = clearTimeout, stopTimeout = 105_000 }) {
  let active;
  let retry;
  let wanted = false;
  let failures = 0;

  function backoff(since) {
    if (!wanted) return;
    if (now() - since >= 60_000) failures = 0;
    const ms = Math.min(30_000, 500 * 2 ** Math.min(failures++, 6));
    log(`[${name}] 进程退出，${ms} 毫秒后重试。`);
    retry = schedule(() => {
      retry = undefined;
      start();
    }, ms);
  }

  function start() {
    wanted = true;
    if (active || retry !== undefined) return;
    const since = now();
    let child;
    try {
      child = launch();
    } catch {
      backoff(since);
      return;
    }
    for (const stream of [child.stdout, child.stderr]) {
      if (stream) createInterface({ input: stream }).on('line', line => log(`[${name}] ${line}`));
    }
    const instance = { child, since, spawned: false };
    active = instance;
    if (name === 'bridge') child.on('message', message => {
      if (message?.type === 'telegram-receiving') instance.receiving = message.receiving === true;
    });
    instance.done = new Promise(resolve => {
      child.once('spawn', () => { instance.spawned = true; });
      child.on('error', () => log(`[${name}] 子进程操作失败。`));
      child.once('exit', () => { instance.spawned = false; });
      child.once('close', () => {
        active = undefined;
        backoff(since);
        resolve();
      });
    });
  }

  async function stop(signal = 'SIGTERM') {
    wanted = false;
    failures = 0;
    if (retry !== undefined) {
      cancel(retry);
      retry = undefined;
    }
    const instance = active;
    if (!instance) return;
    if (!instance.stopping) {
      instance.stopping = true;
      const timer = schedule(() => instance.child.kill('SIGKILL'), stopTimeout);
      instance.done.then(() => cancel(timer));
      instance.child.kill(signal);
    }
    await instance.done;
  }

  function status() {
    return active?.spawned
      ? { state: 'running', since: new Date(active.since).toISOString() }
      : { state: 'stopped', since: null };
  }

  function isReceiving() {
    return Boolean(active?.spawned && !active.stopping && active.receiving);
  }
  return { start, stop, status, isReceiving };
}

function superviseRuntime({ engine, bridge, workers, console: consoleProcess }) {
  const runtime = [engine, ...workers, bridge];
  let restarting;
  let stopping = false;

  function start({ configured }) {
    consoleProcess.start();
    if (configured) for (const service of runtime) service.start();
  }

  async function stopRuntime(signal) {
    // 桥先排空，它还需要向引擎查询和确认最终回执。
    const workersStopped = Promise.all(workers.map(worker => worker.stop(signal)));
    await bridge.stop(signal);
    await Promise.all([engine.stop(signal), workersStopped]);
  }

  function restart() {
    if (stopping) throw Error('监督进程正在退出');
    restarting ??= (async () => {
      await stopRuntime('SIGTERM');
      if (stopping) throw Error('监督进程正在退出');
      for (const service of runtime) service.start();
      return { restarted: true };
    })().finally(() => { restarting = undefined; });
    return restarting;
  }

  async function stop(signal) {
    stopping = true;
    await Promise.all([consoleProcess.stop(signal), stopRuntime(signal)]);
  }

  function status() {
    return { ...engine.status(), receiving: bridge.isReceiving?.() ?? false };
  }
  return { start, restart, stop, status };
}

module.exports = { supervise, superviseRuntime };

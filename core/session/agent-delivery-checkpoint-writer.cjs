// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../contracts/diagnostic-error.cjs');

const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs');
const path = require('node:path');
const { CHECKPOINT_FILE, publishFile } = require('./agent-delivery-checkpoint-file.cjs');

function createCheckpointWriter(file, { snapshot, committed, log, write = publishFile }) {
  let revision = 0, saved = 0, active, timer, closing;
  let backoff = 100;
  let established = path.basename(file) !== CHECKPOINT_FILE;

  async function establish() {
    if (established) return;
    const marker = file + '.established';
    const info = fs.lstatSync(marker, { throwIfNoEntry: false });
    if (info && !info.isFile()) throw new Error('通知见证类型异常');
    await publishFile(marker, 'v2\n', { signal: publish.signal });
    established = true;
  }
  const publish = new AbortController();

  function schedule(ms) {
    if (timer || closing || saved === revision) return;
    timer = setTimeout(() => {
      timer = undefined;
      void flush();
    }, ms);
    timer.unref();
  }

  function dirty() {
    revision++;
    schedule(100);
  }

  function flush() {
    if (active) return active;
    if (saved === revision) return Promise.resolve(true);
    clearTimeout(timer);
    timer = undefined;
    const target = revision;
    active = (async () => {
      let state;
      try {
        state = await snapshot();
        await write(file, JSON.stringify(state) + '\n', { signal: publish.signal });
        await establish();
        // 正式快照耐久后即确认。原件回收由独立队列负责。
        saved = target;
        backoff = 100;
        committed(state);
        return true;
      } catch (error) {
        log(`[engine-checkpoint] 写盘失败 event=${state?.eventId ?? '?'}：${diagnosticError(error)}`);
        backoff = Math.min(5000, backoff * 2);
        return false;
      }
    })().finally(() => {
      active = undefined;
      schedule(backoff);
    });
    return active;
  }

  async function commit() {
    const required = revision;
    while (saved < required) {
      if (!await flush()) return false;
    }
    return true;
  }

  function close(end = Date.now() + 2000) {
    closing ??= (async () => {
      clearTimeout(timer);
      const controller = new AbortController();
      try {
        return await Promise.race([
          (async () => {
            if (active) await active;
            return Date.now() < end && await flush();
          })(),
          delay(Math.max(0, end - Date.now()), false, { signal: controller.signal }),
        ]);
      } finally {
        controller.abort();
        publish.abort();
      }
    })();
    return closing;
  }

  return { dirty, commit, close };
}

module.exports = { createCheckpointWriter };

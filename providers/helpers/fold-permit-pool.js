// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

class AsyncPermitPool {
  constructor(maxConcurrent = 1) {
    this.maxConcurrent = Math.max(1, Math.trunc(Number(maxConcurrent) || 1));
    this.inFlight = 0;
    this.waiters = [];
  }

  _grant(waiter) {
    if (waiter.timer) { clearTimeout(waiter.timer); waiter.timer = null; }
    waiter.cleanup?.();
    this.inFlight += 1;
    let released = false;
    waiter.resolve({
      waitMs: Date.now() - waiter.queuedAt,
      inFlight: this.inFlight,
      release: () => {
        if (released) return;
        released = true;
        this.inFlight = Math.max(0, this.inFlight - 1);
        while (this.waiters.length && this.inFlight < this.maxConcurrent) {
          this._grant(this.waiters.shift());
        }
      },
    });
  }

  // 等位可以有上限。
  // 实测 wait_ms 最大到 2,513,575ms（42 分钟），而 startedAt 是**拿到位子之后**
  // 才计时的——等位既不算进这一档的超时，也不受整条链的总预算约束。于是出现
  // 「wait_ms=598881 + elapsed_ms=599960」这种一档吃掉 20 分钟的情况，后面的档
  // 连轮都轮不到。给等位一个上限：等不到就让这一档跳过，把时间留给别的档。
  acquire(maxWaitMs = 0, signal = null) {
    return new Promise((resolve, reject) => {
      const waiter = { queuedAt: Date.now(), resolve };
      const abort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.cleanup?.();
        const error = new Error('heartbeat permit wait stopped');
        error.code = 'HEARTBEAT_YIELD'; error.stopReason = 'owner_returned';
        reject(error);
      };
      if (signal?.aborted) { abort(); return; }
      if (signal) {
        waiter.cleanup = () => signal.removeEventListener('abort', abort);
        signal.addEventListener('abort', abort, { once: true });
      }
      // 已经有人排队时禁止新请求插队；permit 在 release 内直接转交，避免
      // 「inFlight 先减到 0、旧 waiter 尚未恢复」这一微任务间隙冒出并发 2。
      if (this.inFlight < this.maxConcurrent && this.waiters.length === 0) {
        this._grant(waiter);
        return;
      }
      const bounded = Math.trunc(Number(maxWaitMs) || 0);
      if (bounded > 0) {
        waiter.timer = setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          waiter.cleanup?.();
          const error = new Error(`等待折叠端点许可超过 ${Math.round(bounded / 1000)}s，本档跳过`);
          error.foldCandidateSkipped = true;
          error.permitWaitTimeout = true;
          reject(error);
        }, bounded);
        waiter.timer.unref?.();
      }
      this.waiters.push(waiter);
    });
  }
}

module.exports = { AsyncPermitPool };

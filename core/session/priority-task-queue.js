// SPDX-License-Identifier: AGPL-3.0-only AND MIT
'use strict';

// Portions derived from Codex-tg-Bridge/src/group-batcher.mjs (MIT).
// Copyright (c) 2026 Codex-tg-Bridge contributors. See THIRD_PARTY_NOTICES.md.

// 通用的优先级任务队列：一次只跑一个任务，按优先级（高的先）再按入队先后排，不抢占正在跑的任务。
// 引擎的模型调用排程（engine-turn-scheduler.js）用它；原来写在 Telegram 群聊批处理文件 group-batcher.cjs 里，
// core 为了排队得依赖渠道。正文原样搬来（上面的出处声明随代码一起带过来），group-batcher.cjs 照旧导出它。

class PriorityTaskQueue {
  constructor({ maxSize = 100 } = {}) {
    this.running = false;
    this.sequence = 0;
    this.tasks = [];
    this.maxSize = maxSize;
  }

  run(task, priority = 0) {
    return new Promise((resolve, reject) => {
      if (this.tasks.length >= this.maxSize) {
        reject(new Error(`task queue full (${this.maxSize})`));
        return;
      }
      this.tasks.push({ task, priority, sequence: this.sequence++, resolve, reject });
      this.tasks.sort((left, right) => right.priority - left.priority || left.sequence - right.sequence);
      this.drain();
    });
  }

  async drain() {
    if (this.running) return;
    this.running = true;

    while (this.tasks.length) {
      const next = this.tasks.shift();
      try {
        next.resolve(await next.task());
      } catch (error) {
        next.reject(error);
      }
    }

    this.running = false;
  }
}

module.exports = { PriorityTaskQueue };

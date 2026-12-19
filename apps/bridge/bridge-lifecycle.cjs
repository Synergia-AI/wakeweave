// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');

function createBridgeLifecycle() {
  const bridgeWork = require('../../core/session/maintenance-drain').createTaskDrain();
  let maintenanceRequested = false, shutdownTask = null, pollTask = null, maintenanceHold = null;
  const maintenanceTimers = new Set();
  function maintenanceTimer(callback, ms, repeat = false) {
    const invoke = () => {
      if (!repeat) maintenanceTimers.delete(timer);
      if (!maintenanceRequested) bridgeWork.track(Promise.resolve().then(callback)).catch(error => console.error(`[maintenance-task] ${diagnosticError(error)}`));
    };
    const timer = (repeat ? setInterval : setTimeout)(invoke, ms);
    maintenanceTimers.add(timer);
    return timer;
  }
  function start({ acquireSingleInstanceLock, releaseSingleInstanceLock, askAgent, poll, engine,
    durableDispatcher, groupFlow, PRIVATE_USERS, waitForInflight, groupContext }) {
  // ---------- 入口 ----------
    if (process.argv[2] === '--test') {
      // --test 与 live 桥共用同一个 agy 会话——两个进程并发写同一 conversation 会串台，
      // 所以 --test 也抢单实例锁：live 桥跑着时直接拒绝
      acquireSingleInstanceLock();
      askAgent(process.argv.slice(3).join(' ') || requirePersonaSection('dm').BRIDGE_TEST_GREETING).then(async (r) => {
        console.log('测试回复已生成，字符数=' + String(r).length);
        if (engine.mode === 'daemon-client') await engine.close();
        releaseSingleInstanceLock();
        process.exit(0);
      }).catch(async (error) => {
        console.error(`--test 失败：${diagnosticError(error)}`);
        if (engine.mode === 'daemon-client') await engine.close();
        releaseSingleInstanceLock();
        process.exit(1);
      });
    } else {
      pollTask = poll();
      pollTask.catch(async (error) => {
        if (maintenanceRequested) return;
        console.error(`Telegram 桥启动失败：${diagnosticError(error)}`);
        const closing = engine.close();
        if (engine.mode === 'daemon-client') await closing;
        releaseSingleInstanceLock();
        process.exit(1);
      });
    }

    function shutdownBridge() {
      if (shutdownTask) return shutdownTask;
      maintenanceRequested = true;
      engine.pauseNotifications?.();
      // A rejected/unresolved drain must not silently become natural process exit.
      maintenanceHold = setInterval(() => {}, 1000);
      for (const timer of maintenanceTimers) { clearTimeout(timer); clearInterval(timer); }
      maintenanceTimers.clear();
      durableDispatcher.beginDrain();
      const flowStopped = groupFlow.stop();
      const owner = [...PRIVATE_USERS][0];
      const engineMaintenance = engine.beginMaintenance({ source: 'telegram', trustZone: 'dm',
        senderId: owner, chatId: owner, senderIsBot: false });
      shutdownTask = (async () => {
        await engineMaintenance;
        await Promise.allSettled([pollTask]);
        await durableDispatcher.drain();
        await waitForInflight();
        await bridgeWork.drain();
        await flowStopped;
        groupContext.close();
        if (engine.drainClose) await engine.drainClose();
        else await engine.close();
        releaseSingleInstanceLock();
        clearInterval(maintenanceHold);
      })();
      return shutdownTask;
    }
    // 排空出错原来只打一行「未完成，保留进程」，进程不退也不干活、占着单实例锁，
    // 只能等 systemd 强杀；不是 systemd 发的信号就永远不退。现在出错或到点（停机超时 90 秒，留 20 秒余量）
    // 都先落盘、放锁再退出；没排完的 update 还在收件档里，下次启动重放。
    const SHUTDOWN_DEADLINE_MS = 70_000;
    let exiting = false;
    async function exitAfterFailedDrain(why) {
      if (exiting) return;
      exiting = true;
      console.error(`[maintenance] ${why}；没排完的留在收件档，下次启动重放，先退出`);
      try {
        groupContext.flushPassiveHistory();
      } catch (error) { console.error(`[maintenance] 群聊被动缓冲落盘失败：${diagnosticError(error)}`); }
      try { if (engine.mode === 'daemon-client') await engine.close(); }
      catch (error) { console.error(`[maintenance] 通知检查点未提交：${diagnosticError(error)}`); }
      releaseSingleInstanceLock();
      clearInterval(maintenanceHold);
      process.exit(1);
    }
    for (const signal of ['SIGTERM', 'SIGINT']) {
      process.on(signal, () => {
        setTimeout(() => exitAfterFailedDrain(`排空 ${SHUTDOWN_DEADLINE_MS / 1000} 秒还没完成`), SHUTDOWN_DEADLINE_MS).unref?.();
        shutdownBridge().then(() => { if (!exiting) process.exit(0); })
          .catch(error => exitAfterFailedDrain(`排空没完成：${diagnosticError(error)}`));
      });
    }
    process.on('exit', releaseSingleInstanceLock);
  }
  return { bridgeWork, maintenanceTimer, isDraining: () => maintenanceRequested, start };
}
module.exports = { createBridgeLifecycle };

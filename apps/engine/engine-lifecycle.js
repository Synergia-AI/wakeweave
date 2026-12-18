// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { waitUntil } = require('../../core/session/maintenance-drain');

// systemd 的 TimeoutStopSec 是 2 分钟，进程外层死线是 100 秒；内层排空最多等 60 秒，留 40 秒给通知落盘与套接字收尾。
const DRAIN_CLOSE_LIMIT_MS = 60000;

function createLifecycle({ backend, getEngineApi, heartbeat, queueState, log, drainCloseLimitMs = DRAIN_CLOSE_LIMIT_MS }) {
  let engineClosed = false;
  let maintenance = false;
  let maintenanceTask = null;
  let maintenanceLease = null;
  let drainTask = null;
  // 桥收到 SIGTERM 会先把引擎切进维护态。只重启桥时引擎不退出，原来全仓没有一处把它改回来，
  // 心跳 tick 被清掉、自主回合一律 maintenance，直到下次重启引擎。新桥连上会解除；桥一直没回来，十分钟后自己解除。
  const MAINTENANCE_LEASE_MS = 10 * 60 * 1000;
  return {
    isClosed: () => engineClosed,
    inMaintenance: () => maintenance,
    beginMaintenance: (options) => {
      if (!maintenanceTask) {
        maintenance = true;
        const upkeep = (async () => backend.beginMaintenance?.(options))();
        clearTimeout(maintenanceLease);
        maintenanceLease = setTimeout(() => {
          if (getEngineApi().endMaintenance('lease_expired').resumed) log('[maintenance] 十分钟没等到桥回来，也没停引擎，自己解除维护态');
        }, MAINTENANCE_LEASE_MS);
        maintenanceLease.unref?.();
        maintenanceTask = (async () => {
          const stopHeartbeat = async () => {
            await heartbeat.beginMaintenance();
            await heartbeat.getUnpublishedDraftRecovery();
          };
          for (const result of await Promise.allSettled([upkeep, stopHeartbeat()])) {
            if (result.status === 'rejected') throw result.reason;
          }
          return { maintenance: true };
        })();
      }
      return maintenanceTask;
    },
    // 引擎自己在排空（drainClose）或已关闭时不解除：那是真的要停。
    endMaintenance: (why = 'bridge_reconnected') => {
      if (!maintenance || drainTask || engineClosed) return { maintenance, resumed: false };
      clearTimeout(maintenanceLease);
      maintenanceLease = null;
      maintenance = false;
      maintenanceTask = null;
      backend.endMaintenance?.();
      heartbeat.endMaintenance();
      heartbeat.requestDraftRecovery();
      log(`[maintenance] 解除维护态（${why}），心跳和群链恢复试探照常`);
      return { maintenance: false, resumed: true };
    },
    drainClose: () => {
      if (!drainTask) drainTask = (async () => {
        const drained = (async () => {
          await getEngineApi().beginMaintenance();
          await waitUntil(() => { if (engineClosed) return true; const state = queueState(); return !state.running && !state.pending; });
          if (!engineClosed) await backend.drain?.();
          return 'drained';
        })();
        // 原来一直等到队列清空，自己没有时限，靠 systemd 两分钟后 SIGKILL 兜底，收尾来不及做。
        // 整段排空最多等 DRAIN_CLOSE_LIMIT_MS，还没完就记下还剩什么、照常收尾退出。
        let limitTimer;
        const limit = new Promise(resolve => { limitTimer = setTimeout(() => resolve('timeout'), drainCloseLimitMs); limitTimer.unref?.(); });
        const outcome = await Promise.race([drained, limit]);
        clearTimeout(limitTimer);
        if (outcome === 'timeout') {
          const { running, pending } = queueState();
          log(`[maintenance] 排空等了 ${drainCloseLimitMs / 1000} 秒还没完（${running ? '还有一个请求在跑' : '没有在跑的请求'}，排队 ${pending} 个），先收尾退出，不等 systemd 强杀`);
        }
        return await getEngineApi().close();
      })();
      return drainTask;
    },
    close: () => {
      engineClosed = true;
      clearTimeout(maintenanceLease);
      maintenanceLease = null;
      heartbeat.stop();
      // 停 agy 客户端（有总时限、不抛）；没启用时这里是 undefined，返回值和原来一样
      const agyStopping = backend.agyMain?.stop('engine-close');
      const closed = backend.close();
      return agyStopping ? agyStopping.then(() => closed) : closed;
    },
  };
}

module.exports = { createLifecycle, DRAIN_CLOSE_LIMIT_MS };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { PriorityTaskQueue } = require('./priority-task-queue.js');
const { normalizeRequestContext } = require('../turn/request-context.js');
const { heartbeatRuntime } = require('../turn/heartbeat-context');

function createTurnScheduler({ backend, mode, memoryRuntimeRole, heartbeatClock,
  isTripped, isMaintenance, inspectFolding, foregroundReceivedAt, foregroundStarted, requestDraftRecovery }) {
  const { capabilities } = backend;
  const modelQueue = new PriorityTaskQueue();
  const pendingForeground = new Map();

  function heartbeatQueueState() {
    const folding = inspectFolding();
    const arrivals = [...pendingForeground.values()].filter(value => value !== null);
    const pendingSince = arrivals.length ? Math.min(...arrivals) : null;
    const measuredAt = heartbeatClock();
    return { foregroundRunning: modelQueue.running, foregroundPending: modelQueue.tasks.length > 0, folding,
      pendingOwnerCount: arrivals.length, pendingOwnerSince: pendingSince, pendingMeasuredAt: measuredAt,
      pendingForegroundWaitMs: pendingSince === null ? null : Math.max(0, measuredAt - pendingSince),
      pendingClockAnomaly: pendingSince !== null && measuredAt < pendingSince };
  }

  return {
    run: (execute, priority) => modelQueue.run(execute, priority),
    state: () => ({ running: modelQueue.running, pending: modelQueue.tasks.length }),
    heartbeatQueueState,
    recoverCommittedAsk: requestContext => modelQueue.run(() => (
      capabilities.recoverCommittedAsk ? capabilities.recoverCommittedAsk(requestContext) : null
    ), 10),
    runAutonomous: (execute) => {
      if (isMaintenance()) return Promise.resolve({ stopReason: 'maintenance' });
      if (!capabilities.autonomous || memoryRuntimeRole !== 'chat') throw new Error('当前backend不支持心跳主会话接线');
      const state = heartbeatQueueState();
      if (state.foregroundRunning || state.foregroundPending) {
        return Promise.resolve({ stopReason: 'foreground_busy' });
      }
      if (isTripped()) return Promise.resolve({ stopReason: 'circuit_open' });
      if (typeof execute !== 'function') throw new Error('Missing autonomous executor');
      return modelQueue.run(() => execute({
        ask: (parts, onChunk, requestContext, onResultMeta) => {
          const context = normalizeRequestContext(requestContext, { allowLegacy: false });
          if (!heartbeatRuntime(context)) throw new Error('Autonomous ask requires engine capability');
          return backend.ask(parts, onChunk, context, onResultMeta);
        },
        archivePartial: (context, metadata) => capabilities.appendTurn(
          '自主回合中断（engine触发，不是用户发言）', '', {
            source: 'heartbeat', trustZone: context.trustZone, causalIds: context.causalIds,
            heartbeat: metadata,
          }),
      }), -10);
    },
    // 主会话问答入口：进队列，按优先级串行（私聊/终端 10、群 0、管理 100）。
    // onChunk 是可选的流式分段回调，只有 OpenRouterClient 认得；agy/acp-diagnostic
    // 的 ask(parts) 只声明一个参数，多传的 onChunk 会被 JS 安静忽略，不需要按
    // backend 分别处理
    ask: (parts, priority = 10, onChunk, requestContext = null, onResultMeta = null) => {
      const receivedAt = heartbeatClock();
      const pendingId = Symbol('foreground-pending');
      let ownerReceivedAt = null;
      try {
        const pendingContext = normalizeRequestContext(requestContext || {}, { allowLegacy: true });
        ownerReceivedAt = foregroundReceivedAt(pendingContext, receivedAt);
      } catch (_) { /* Original context validation still occurs at queue start. */ }
      pendingForeground.set(pendingId, ownerReceivedAt);
      const result = modelQueue.run(() => {
        pendingForeground.delete(pendingId);
        const context = normalizeRequestContext(requestContext || {}, { allowLegacy: true });
        if (context.isGroup && !capabilities.group) {
          throw new Error(`backendMode=${mode} 无法提供群聊 no-tools 硬隔离，已 fail-closed`);
        }
        if (!context.isGroup && !capabilities.privateChat) throw new Error(`backendMode=${mode} 不支持私聊`);
        foregroundStarted(context, receivedAt);
        return backend.ask(parts, capabilities.streaming ? onChunk : undefined, context, onResultMeta);
      }, priority);
      return result.finally(() => {
        pendingForeground.delete(pendingId);
        requestDraftRecovery(); // Background repair never delays the ordinary response.
      });
    },
  };
}

module.exports = { createTurnScheduler };

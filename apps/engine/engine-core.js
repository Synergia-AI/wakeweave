// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');
const path = require('node:path');
/*
 * engine-core —— 角色的引擎层

 *
 * 把原来散在 bridge.js 里的 backend 选择 switch、modelQueue（PriorityTaskQueue）、
 * 换会话命令的 reset/init 实际执行，收拢成唯一持有"角色大脑"的模块。
 * 可在桥进程内直接调用，也可由独立守护进程持有，桥使用套接字客户端。
 *
 * 并发正确性：进入同一主会话的模型调用必须经 modelQueue 串行——
 * ConversationHistory 的 ask() 是"读 history → 调模型 → append"，_writeChain
 * 只保护最后一步；两路输入并发 ask 会读到同一份旧 history 导致上下文错乱。
 * 优先级语义：会话管理(100) > 私聊/终端(10) > 群聊(0) > 自主心跳(-10)。
 */
const { createConfigJsonStore } = require('../../core/config/config-json-store.js');
const { persistSelectedModel } = require('../../core/config/model-settings.js');
const { createEnrollmentPool } = require('../../providers/agy/accounts/agy-enrollment-pool.js');
const { createEnrollmentSessions } = require('../../providers/agy/accounts/agy-enrollment-session.js');
const { deployPath } = require('../../core/config/deploy-root.js');
const { createBackend } = require('./engine-backend.js');
const { createTurnScheduler } = require('../../core/session/engine-turn-scheduler.js');
const { createHeartbeatLink, heartbeatRpc } = require('./engine-heartbeat-link.js');
const { createLifecycle } = require('./engine-lifecycle.js');
const { createManagementAuthorization, createManagement } = require('./engine-management.js');
const { createMemoryRuntime, createMemoryCommands, inspectMemoryFolding,
  runMemoryMaintenance, summarizeMemoryMaintenanceResult } = require('../../memory/worker/engine-memory-runtime.js');

function createEngineCore({
  config = {},
  env = {},
  stateFiles = {},          // 测试注入隔离路径用；生产缺省用部署根下的默认文件
  workdir = null,           // acp-diagnostic 专用
  acpSessionId = null,      // acp-diagnostic 专用
  onAcpReady = () => {},    // acp-diagnostic 专用（bridge 侧持久化 session id）
  onAcpFatal = () => {},    // acp-diagnostic 专用（bridge 侧决定怎么通知用户）
  notify = async () => {},  // 断路器跳闸等状态通知（bridge 传 sendMessage 包装）
  onThoughtDelivery = () => {}, // AGY 采纳终稿的思考链推送回调（bridge 仅发给 owner 私聊）
  log = console.log,
  memoryRuntimeRole = 'chat',
  heartbeatHooks = null,
  heartbeatClock = Date.now,
} = {}) {
  const mode = config.backendMode || 'agy';
  const files = {
    conversationFile: stateFiles.conversationFile || deployPath(runtimeName('agyConversationFile')),
    circuitFile: stateFiles.circuitFile || deployPath('.circuit-state'),
    versionFile: stateFiles.versionFile || deployPath('.agy-version'),
    historyFile: stateFiles.historyFile || deployPath(runtimeName('conversationHistoryFile')),
    usageLogFile: stateFiles.usageLogFile || deployPath('.openrouter-usage.jsonl'),
  };
  const memory = createMemoryRuntime({ config, historyFile: files.historyFile, mode });
  const memoryJobs = memory.jobs;
  const backend = createBackend({
    mode, config, env, workdir, acpSessionId, onAcpReady, onAcpFatal, notify, onThoughtDelivery, log, files, memoryRuntimeRole, memory,
  });

  const configStore = createConfigJsonStore(workdir ? path.join(workdir, 'config.json') : deployPath('config.json'));
  const agyEnrollment = backend.agyMain ? createEnrollmentSessions({
    pool: createEnrollmentPool({ configStore, executor: backend.agyMain }),
    socketPath: runtimeName('agyEnrollmentSocket'), fallbackCommand: runtimeName('agyEnrollmentFallbackCommand'), log,
  }) : null;

  const isTripped = () => (typeof backend.isTripped === 'function' ? backend.isTripped() : false);
  const ownerIds = new Set((config.privateUserIds || []).map(String));
  const authorizeManagement = createManagementAuthorization(ownerIds);
  if (isTripped()) {
    log('[circuit] 启动时发现断路器已跳闸，保持 dormant（收消息但不回）；只有断网跳的会在网通后自己合上');
  }

  if (config.memoryMaintenanceTrigger === 'turn') {
    throw new Error('memoryMaintenanceTrigger=turn 已被移除：记忆整理只能由折叠事件触发');
  }
  if (memoryRuntimeRole === 'chat') {
    log('[memory] chat PID 只记录原始轮次和折叠事件；抽取、核验、卡片、投影与快照均由独立 worker 执行');
  }

  // Read lifecycle state lazily; the heartbeat wiring starts only after this one shared API is assembled.
  const heartbeat = createHeartbeatLink({
    backend, config, env, ownerIds, memoryRuntimeRole, heartbeatHooks, heartbeatClock, log,
    engineClosed: () => lifecycle.isClosed(), inMaintenance: () => lifecycle.inMaintenance(),
  });
  const scheduler = createTurnScheduler({
    backend, mode, memoryRuntimeRole, heartbeatClock, isTripped,
    isMaintenance: () => lifecycle.inMaintenance(),
    inspectFolding: () => inspectMemoryFolding(backend, memoryJobs, log),
    foregroundReceivedAt: heartbeat.foregroundReceivedAt,
    foregroundStarted: heartbeat.foregroundStarted,
    requestDraftRecovery: heartbeat.requestDraftRecovery,
  });
  const management = createManagement({ capabilities: backend.capabilities, mode, authorizeManagement, run: scheduler.run, log });
  const { describeModels, ...managementCommands } = management;
  const lifecycle = createLifecycle({ backend, getEngineApi: () => engineApi, heartbeat, queueState: scheduler.state, log });
  const engineApi = {
    mode,
    // inprocess 构造是同步完成的，永远"已就绪"——跟引擎-client.js 的
    // 异步 ready 保持同一套接口形状，bridge.js 不用按 engineMode 分别处理
    ready: Promise.resolve(),
    isTripped,
    getHeartbeatRuntime: heartbeat.getHeartbeatRuntime,
    getMemoryWorkerStatus: () => memoryJobs?.diagnostics() ?? { status: 'disabled' },
    getUnpublishedDraftRecovery: heartbeat.getUnpublishedDraftRecovery,
    getUnpublishedDraftRecoveryStatus: heartbeat.getUnpublishedDraftRecoveryStatus,
    getHeartbeatFailure: heartbeat.getHeartbeatFailure,
    recoverCommittedAsk: scheduler.recoverCommittedAsk,
    getFrozenForegroundPublication: heartbeat.getFrozenForegroundPublication,
    inspectForegroundPublicationLineage: heartbeat.inspectForegroundPublicationLineage,
    heartbeatRequest: (op, payload, context) => heartbeatRpc(engineApi,
      config.privateUserIds || [], op, payload, context),
    heartbeatQueueState: scheduler.heartbeatQueueState,
    runAutonomous: scheduler.runAutonomous,
    ask: scheduler.ask,
    ...managementCommands,
    agyEnrollment,
    persistSelectedModel: persistSelectedModel.bind(null, configStore, log),
    ...createMemoryCommands({ backend, mode, memoryRuntimeRole, memoryJobs, authorizeManagement }),
    describeModels,
    beginMaintenance: lifecycle.beginMaintenance,
    endMaintenance: lifecycle.endMaintenance,
    drainClose: lifecycle.drainClose,
    close() {
      agyEnrollment?.close();
      return lifecycle.close();
    },
  };
  heartbeat.start(engineApi);
  return engineApi;
}

module.exports = {
  createEngineCore,
  runMemoryMaintenance,
  summarizeMemoryMaintenanceResult,
};

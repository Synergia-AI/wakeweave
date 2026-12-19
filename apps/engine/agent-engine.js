// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');
/*
 * 引擎 —— 把 engine-core.js 包成一个可被多端 attach 的守护进程

 *
 * 传输：Node 内置 net 模块 Unix domain socket，帧格式 NDJSON（readline 逐行读，
 * 换行分隔 JSON 写），不引入 ndjson/node-ipc 等第三方依赖。
 *
 * 协议：
 *   request  { requestId, source: 'telegram'|'terminal', route?, payload: {text, images?}, priority? }
 *   event    { eventId, turnId, phase: 'received'|'started'|'final'|'error', source, text?, assistant?, error? }
 *   response { requestId, ok, assistant?, error? }   —— 事务结果，永远回给发起请求的那个客户端
 *   replay   { lastEventId }                          —— 客户端重连后主动请求补发
 *
 * response 是事务结果只回发起方；event 是广播给所有连着的客户端的观察流——
 * 这两个职责不能混。
 *
 */
try {
  require('../shared/install-agent-deploy-profile.js');
  require('../shared/install-agent-persona-pack.js');
} catch (error) {
  if (require.main !== module) throw error;
  return require('../shared/startup-error.cjs').reportStartupError('引擎', error);
}

const net = require('node:net');
const fs = require('node:fs');
const { encodeFrame } = require('../../core/contracts/engine-jsonl.cjs');
const { createEngineCore } = require('./engine-core.js');
const { DRAIN_CLOSE_LIMIT_MS } = require('./engine-lifecycle.js');
const { deployRoot, deployPath } = require('../../core/config/deploy-root.js');
const { serializeEngineError } = require('../../core/contracts/engine-error-contract.js');
const { createEventStream } = require('./agent-engine-events.js');
const { createAskReceipts } = require('../../core/session/agent-engine-receipts.js');
const { createAskHandler } = require('./agent-engine-ask.js');
const { createEngineRpc } = require('./agent-engine-rpc.js');
const { ENGINE_RPC_LIMITS, createEngineConnection } = require('./agent-engine-connection.js');

function createAgentEngineDaemon({
  socketPath = deployPath(runtimeName('engineSocketFile')),
  eventLogPath = deployPath(runtimeName('terminalEventsFile')),
  maxEventLogEntries = 1000,
  maxEventLogAgeMs = 24 * 60 * 60 * 1000,
  engine = null,           // 注入用（测试传假 engine）；生产缺省走 createEngineCore(engineOpts)
  engineOpts = {},
  ownerIds = engineOpts.config?.privateUserIds || [],
  now = Date.now,
  log = () => {},
  rpcLimits = ENGINE_RPC_LIMITS,
} = {}) {
  const { maxRequestBytes, maxPendingBytes, maxClients } = { ...ENGINE_RPC_LIMITS, ...rpcLimits };
  const clients = new Map();
  const awaitingLedger = new Set();
  const recentThoughts = [];
  const MAX_RECENT_THOUGHTS = 20;
  const RECENT_THOUGHT_TTL_MS = 5 * 60 * 1000;
  function publishThoughtDelivery(payload) {
    if (!payload || typeof payload !== 'object' || stopping) return;
    const atMs = now();
    const line = encodeFrame({ type: 'thought_delivery', payload });
    recentThoughts.push({ atMs, line });
    while (recentThoughts.length > MAX_RECENT_THOUGHTS) recentThoughts.shift();
    const bytes = clients.size ? Buffer.byteLength(line) : 0;
    for (const client of clients.values()) client.publishLine(line, bytes);
  }
  const requests = require('../../core/session/maintenance-drain').createTaskDrain();
  let stopping = false, drainTask = null;
  let realEngine = engine;
  const managementOwners = new Set((ownerIds || []).map(String));
  const getEngine = () => realEngine;

  const events = createEventStream({
    eventLogPath, maxEventLogEntries, maxEventLogAgeMs, now, log,
    onNotificationReady() {
      if (stopping || !awaitingLedger.size) return;
      const status = events.notificationStatus(false);
      if (status.notificationStatus || !status.eventLedgerId) return;
      // 新握手沿用桥本来的检查点和观察账重放，补读未识别账代期间的通知。
      for (const client of awaitingLedger) client.disconnect('通知账代已核对；重连后补读观察账');
    },
    publishLine(line) {
      const bytes = clients.size ? Buffer.byteLength(line) : 0;
      for (const client of clients.values()) {
        // 连线错误仍由 attachClient 的 socket/readline 两层接收。
        // 现在由 socket 与有界帧读取器管理连接，写入失败仍只影响观察端。
        client.publishLine(line, bytes);
      }
    },
  });
  const receipts = createAskReceipts({
    recoverCommittedAsk: context => getEngine().recoverCommittedAsk?.(context),
    writeLine: (socket, line) => clients.get(socket)?.writeResponse(line),
  });
  const { respond } = receipts;
  const handleAsk = createAskHandler({ getEngine, respond, publish: events.publish });
  const handleRequest = createEngineRpc({ getEngine, managementOwners, respond, handleAsk });

  function attachClient(socket) {
    if (stopping) { socket.end(); return; }
    if (clients.size >= maxClients) {
      log(`[engine-rpc] 拒绝连接：已达 ${maxClients} 个客户端`);
      socket.on('error', () => {});
      socket.destroy();
      return;
    }
    const client = createEngineConnection(socket, {
      maxRequestBytes, maxPendingBytes, log,
      onFrame: msg => handleFrame(socket, client, msg),
      onClose() {
        clients.delete(socket);
        if (awaitingLedger.delete(client) && !awaitingLedger.size) events.watchNotificationLedger(false);
        receipts.forget(socket);
      },
    });
    clients.set(socket, client);
    // 新客户端一连上就同步一次当前断路器状态，不用等它自己发第一个请求才知道
    // （bridge/terminal 的 isTripped() 都是同步读本地缓存，得先有一条初始值兜底）
    try {
      const eventReplayFrom = events.replayAnchor();
      const tripped = realEngine.isTripped();
      const status = events.notificationStatus();
      if (status.notificationStatus === 'unavailable' && !status.eventLedgerId) {
        awaitingLedger.add(client);
        if (awaitingLedger.size === 1) events.watchNotificationLedger(true);
      }
      client.writeLine(encodeFrame({ type: 'status', tripped, recoverAskVersion: 1,
        eventReplayFrom, eventReplayVersion: 1, ...status }));
      const cutoff = now() - RECENT_THOUGHT_TTL_MS;
      for (const item of recentThoughts) {
        if (item.atMs >= cutoff) client.publishLine(item.line, Buffer.byteLength(item.line));
      }
    } catch (_) { /* 客户端连上瞬间就断，忽略 */ }
    // readline.Interface 自己也是个 EventEmitter，input（socket）出错时会在 rl 上
    // 再发一次 'error'——只在裸 socket 上挂监听不够，rl 这边不接会变成 unhandled
    // crash（watcher 粗暴断线后 broadcastEvent 写它触发 EPIPE）
    // 有界读取器没有独立的 EventEmitter，连接模块负责监听 socket 错误。
  }

  function handleFrame(socket, client, msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'recover_ask') receipts.recover(socket, msg);
    else if (msg.type === 'ack_ask') receipts.acknowledge(msg);
    else if (msg.type === 'request') {
      receipts.register(msg);
      if (stopping) { respond(socket, msg.requestId, false, { error: 'engine maintenance in progress', code: 'ENGINE_MAINTENANCE' }); return; }
      requests.track(Promise.resolve().then(() => handleRequest(socket, msg)))
        .catch(error => respond(socket, msg.requestId, false, serializeEngineError(error)));
    }
    else if (msg.type === 'replay') {
      const { lastEventId, throughEventId } = msg;
      const bounded = Number.isSafeInteger(lastEventId) && lastEventId >= 0 && Number.isSafeInteger(throughEventId)
        && throughEventId >= lastEventId && throughEventId <= events.lastEventId();
      try { client.replayFrom(events.replayEventsSince(lastEventId, bounded ? throughEventId : null)); }
      catch (error) { client.disconnect(`无法读出事件重放：${error.code || error.name}`); }
    }
  }

  const server = net.createServer((socket) => attachClient(socket));
  let ownsSocket = false;
  let retriedStaleSocket = false;
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  // 工厂的旧调用方不认识 ready；挂一个内部 handler 防止 alive-owner 分支变成
  // unhandled rejection，同时仍把原 Promise 返回给新调用方做明确启动判断。
  ready.catch(() => {});
  server.on('listening', () => {
    ownsSocket = true;
    try { fs.chmodSync(socketPath, 0o600); } catch (_) {}
    try {
      events.recoverNotificationTemps({ resume: true });
      // 先赢得 socket ownership，再构造唯一 history owner。旧实现反过来，第二个
      // factory 即使最终因 EADDRINUSE 失败，也会提前初始化真实 engine。
      // 把工具调用/渠道报错这类执行过程推给终端显示。
      // 只包装 log 流（这些行本来就写 engine.log），匹配到的行额外广播 phase:'exec'。
      // 三条红线天然满足：event 不写 conversation-history（不进保存上下文）、折叠只吃
      // history（不进折叠正文）、bridge 不消费 event 广播（不进 Telegram）。
      // 过滤规则：tool-loop（当前对话的工具执行）与 provider 的 chat 链失败要推；
      // fold/后台维护（fold-endpoint、provider fold、memory、semantic）是后台噪音，不推。
      if (!realEngine) {
        const execLog = (line) => {
          console.log(line);
          const text = String(line);
          const isExec = /^\[tool-loop\]/.test(text)
            || (/^\[provider\]/.test(text) && / chat /.test(text))
            || /^\[circuit\]/.test(text);
          if (isExec) {
            try {
              events.publish({ phase: 'exec', source: 'engine', text });
            } catch (_) { /* 显示层失败不能影响引擎 */ }
          }
        };
        realEngine = createEngineCore({ ...engineOpts, log: execLog, notify: events.notify, onThoughtDelivery: publishThoughtDelivery });
      }
      resolveReady();
    } catch (error) {
      rejectReady(error);
      try { server.close(); } catch (_) {}
      if (ownsSocket) {
        try { fs.unlinkSync(socketPath); } catch (_) {}
        ownsSocket = false;
      }
    }
  });
  server.on('error', (error) => {
    if (error.code !== 'EADDRINUSE' || retriedStaleSocket) {
      rejectReady(error);
      return;
    }
    // 绝不能像旧实现那样看到路径就先 unlink：Unix socket 路径即使有活 daemon
    // 也能被删除，旧进程仍活着但新客户端再也连不上。先 probe，只有 ECONNREFUSED
    // 才认定是崩溃残留并重试一次。
    const probe = net.createConnection(socketPath);
    let settled = false;
    probe.once('connect', () => {
      settled = true;
      probe.destroy();
      rejectReady(new Error(`${runtimeName('engineSocketFile')} 已有活 daemon 监听，拒绝抢占：${socketPath}`));
    });
    probe.once('error', (probeError) => {
      if (settled) return;
      settled = true;
      probe.destroy();
      if (!['ECONNREFUSED', 'ENOENT', 'ENOTSOCK'].includes(probeError.code)) {
        rejectReady(new Error(`无法确认 socket ownership：${probeError.message}`));
        return;
      }
      retriedStaleSocket = true;
      try { fs.unlinkSync(socketPath); } catch (unlinkError) {
        if (unlinkError.code !== 'ENOENT') { rejectReady(unlinkError); return; }
      }
      server.listen(socketPath);
    });
  });
  server.listen(socketPath);

  return {
    server,
    ready,
    notify: events.notify, // 公开出去主要是为了让测试能直接验证 notify 转发链路
    publishThoughtDelivery,
    reportUnsavedNotifications: events.reportUnsavedNotifications,
    drainClose(signal) {
      if (!drainTask) {
        stopping = true;
        drainTask = (async () => {
          await ready;
          const drainDeadline = Date.now() + DRAIN_CLOSE_LIMIT_MS;
          await realEngine.beginMaintenance?.();
          let reqTimer;
          await Promise.race([
            requests.drain(),
            new Promise((resolve) => {
              reqTimer = setTimeout(resolve, Math.max(0, drainDeadline - Date.now()));
              reqTimer.unref?.();
            }),
          ]);
          clearTimeout(reqTimer);
          const drained = !requests.size && Date.now() < drainDeadline;
          if (drained && realEngine.drainClose) await realEngine.drainClose();
          else await realEngine.close?.();
          await events.drainNotifications(signal);
          // end flushes already-written final responses before closing the socket.
          await Promise.all([...clients.values()].map(client => client.end()));
          for (const client of clients.values()) client.disconnect();
          await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
          if (ownsSocket) {
            try { fs.unlinkSync(socketPath); } catch (error) { if (error.code !== 'ENOENT') throw error; }
            ownsSocket = false;
            // 此时进程仍持有实例锁。只有正常排空才封住发号器并退还余号。
            if (drained && !signal?.aborted) events.finishSequence();
          }
        })();
      }
      return drainTask;
    },
    close() {
      events.closeNotifications();
      for (const client of clients.values()) client.disconnect();
      try { server.close(); } catch (_) {}
      if (ownsSocket) {
        try { fs.unlinkSync(socketPath); } catch (_) {}
        ownsSocket = false;
      }
      if (realEngine) realEngine.close();
    },
  };
}

module.exports = { createAgentEngineDaemon };

// ---------- 独立进程入口：只在直接运行时执行，被 require 时不跑 ----------
function startEngine() {
  try {
    require('./agent-engine-process.js').startEngineProcess({ createDaemon: createAgentEngineDaemon, workdir: deployRoot() });
  } catch (error) {
    require('../shared/startup-error.cjs').reportStartupError('引擎', error);
  }
}
module.exports.startEngine = startEngine;

if (require.main === module) startEngine();

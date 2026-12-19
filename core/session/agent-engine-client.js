// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../contracts/diagnostic-error.cjs');
const { runtimeName } = require('../contracts/runtime-identity.cjs');
/* 引擎-client —— bridge.js（daemon 模式）和终端入口共用的瘦客户端（与进程内引擎同接口）。 */
const net = require('node:net');
const readline = require('node:readline');
const { encodeFrame, decodeFrame, MAX_ENGINE_REQUEST_BYTES } = require('../contracts/engine-jsonl.cjs');
const { normalizeRequestContext } = require('../turn/request-context.js');
const { deployPath } = require('../config/deploy-root.js');
const { validateParts } = require('../contracts/request-parts-contract.js');
const { deserializeEngineError } = require('../contracts/engine-error-contract.js');
const { unreceivedRanges } = require('./agent-replay-ranges.cjs');

function createAgentEngineClient({
  socketPath = deployPath(runtimeName('engineSocketFile')),
  source = 'telegram',
  connectTimeoutMs = 5000,
  reconnectDelayMs = 1000,
  rpcTimeoutMs = 60_000,
  onEvent = () => {},     // 终端脚本用来旁观实时 event 流；bridge.js 目前不需要传
  onNotify = () => {},    // 断路器跳闸等通知在 daemon 模式下转发到这里
  onReconnect = () => {}, // 只在"已经成功连过一次、现在正在恢复"时触发（每个离线周期只触发一次）
  defaultRequestContext = null,
  deliveryCheckpoint = null,
  log = () => {},
} = {}) {
  // 两种"连不上"要分开处理：1. 从未连上过 → 超 connectTimeoutMs 后 reject 暴露问题；
  // 2. 连上过再断 → 按 reconnectDelayMs 无限重连并按 lastEventId 补发。
  const requestIdPrefix = `${process.pid.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  let nextRequestSeq = 1;
  const pending = new Map();
  const streamCallbacks = new Map(); // requestId -> onChunk，只有 ask() 传了 onChunk 才会有条目
  let tripped;
  let closed = false;
  let lastEventId = 0;
  let hasReplayAnchor = false;
  // Server replay retains at most 1000 records in production. Keep identities,
  // not a high-water cutoff: different late notifications must still arrive.
  const recentNotifications = new Set();
  let socket = null;
  let rl = null;
  let everConnected = false;
  let reconnectNotified = false;
  const firstConnectDeadline = Date.now() + connectTimeoutMs;

  let currentReady;
  let currentResolve;
  let currentReject;
  let readySettled = false;
  // status 握手之后到 socket 断开之前算连着（停桥时判断引擎还在不在，见 beginMaintenance）
  let connected = false;
  let notificationIssue;
  let recoverySupported = false;
  function newReadyPromise() {
    readySettled = false;
    currentReady = new Promise((resolve, reject) => {
      currentResolve = () => { readySettled = true; resolve(); };
      currentReject = (error) => { readySettled = true; reject(error); };
    });
    // A reconnect waiter may not yet have a caller; retain rejection for callers
    // without generating an unhandled rejection when close ends the offline cycle.
    currentReady.catch(() => {});
  }
  newReadyPromise();
  let firstConnectTimedOut = false;
  function expireFirstConnect() {
    if (closed || everConnected || firstConnectTimedOut) return;
    firstConnectTimedOut = true;
    clearTimeout(firstConnectTimer);
    currentReject(new Error(`连接 ${socketPath} 超时（${connectTimeoutMs}ms 内未完成 status 握手）`));
    try { rl?.close(); } catch (_) {}
    socket?.destroy();
  }
  const firstConnectTimer = setTimeout(expireFirstConnect, Math.max(0, firstConnectDeadline - Date.now()));

  function failAllPending(reason) {
    for (const [, p] of pending) { clearTimeout(p.disconnectTimer); clearTimeout(p.rpcTimer); p.reject(new Error(reason)); }
    pending.clear();
  }

  function attemptConnect(isReconnect) {
    socket = net.createConnection(socketPath);
    rl = readline.createInterface({ input: socket });
    // readline.Interface 是独立的 EventEmitter，input（socket）连接失败/断开时会在
    // rl 自己身上再发一次 'error'——只接 socket 的不够，rl 这边不接会变成 unhandled
    // crash（这个坑在引擎入口那边踩过一次，这里是同一个模式在客户端连接
    // 失败/重连时又冒出来）
    rl.on('error', () => {});
    let statusReceivedThisAttempt = false;
    let replayCursor = isReconnect && everConnected && (lastEventId > 0 || hasReplayAnchor) ? lastEventId : null;
    let replayThrough = null;
    let expectsReplayDone = false;
    let trackContinuousReplay = false;
    const ahead = new Set();

    function advanceContinuousCursor() {
      while (ahead.delete(lastEventId + 1)) lastEventId++;
    }

    function finishReplay(through, missing) {
      const skipped = unreceivedRanges(missing, lastEventId, through, ahead);
      if (skipped.length) log(`[engine-replay] from=${replayCursor} through=${through} missing=${JSON.stringify(skipped)}`);
      lastEventId = Math.max(lastEventId, through);
      for (const id of ahead) if (id <= lastEventId) ahead.delete(id);
      advanceContinuousCursor();
      replayThrough = null;
      expectsReplayDone = false;
    }

    function observeEventId(id) {
      if (!Number.isSafeInteger(id)) return;
      // 重连与 replay 请求之间可先收到实时事件。保留补发进度，免得再次断线时跨过缺口。
      if (id <= lastEventId) return;
      if (!trackContinuousReplay) {
        lastEventId = id;
        return;
      }
      // 老引擎没有完成帧。只推进已连续收到的编号；提前到达的通知照常交付。
      if (id === lastEventId + 1) {
        lastEventId = id;
        advanceContinuousCursor();
      } else if (ahead.size < 1000) ahead.add(id);
    }

    function startReplay(status) {
      const anchor = status.eventReplayFrom;
      if (Number.isSafeInteger(anchor) && anchor >= 0) {
        hasReplayAnchor = true;
        // 首次握手或从无游标的老引擎升级，以当前状态为起点。重启后内存编号可能回落到落盘末号。
        if (replayCursor === null || anchor < replayCursor) {
          lastEventId = anchor;
          return;
        }
        expectsReplayDone = status.eventReplayVersion === 1;
        if (expectsReplayDone || replayCursor < anchor) replayThrough = anchor;
      }
      if (replayCursor !== null) {
        trackContinuousReplay = true;
        socket.write(encodeFrame({ type: 'replay', lastEventId: replayCursor,
          ...(expectsReplayDone ? { throughEventId: replayThrough } : {}) }));
      }
    }

    const connection = socket;
    rl.on('line', async (line) => {
      const msg = decodeFrame(line);
      if (closed || firstConnectTimedOut) return;
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
      if (msg.type === 'status') {
        tripped = typeof msg.tripped === 'boolean' ? msg.tripped : undefined;
        recoverySupported = Number(msg.recoverAskVersion) >= 1;
        if (!statusReceivedThisAttempt) {
          statusReceivedThisAttempt = true;
          notificationIssue = msg.eventSequenceIssue ? '发号不可用，核对高水位、观察账和写入权限'
            : msg.observationIssue ? '观察账不可用，请检查原件' : msg.notificationStatus === 'unavailable'
              ? '通知交接不可用，请核对账代和目录' : undefined;
          if (!deliveryCheckpoint) startReplay(msg);
          else {
            try {
              await deliveryCheckpoint.start(msg, ({ from, through }) => {
                if (connection.destroyed || closed) return;
                replayCursor = from;
                replayThrough = through;
                expectsReplayDone = through !== null;
                connection.write(encodeFrame({ type: 'replay', lastEventId: from,
                  ...(expectsReplayDone ? { throughEventId: through } : {}) }));
              }, () => connection.destroy());
            } catch (_) { connection.destroy(); return; }
            if (connection.destroyed || closed) return;
          }
          everConnected = true;
          connected = true;
          reconnectNotified = false;
          clearTimeout(firstConnectTimer);
          currentResolve();
          for (const [requestId, p] of pending) {
            if (!p.recoverable) continue;
            clearTimeout(p.disconnectTimer); p.disconnectTimer = null;
            if (!recoverySupported) {
              pending.delete(requestId);
              const error = new Error(`daemon 不支持原请求查询，结果需核对：${requestId}`);
              error.manualRetryOnly = true; error.toolSideEffects = true; error.requestId = requestId;
              p.reject(error);
              continue;
            }
            socket.write(encodeFrame({ type: 'recover_ask', requestId, context: p.context }));
          }
        }
      } else if (msg.type === 'replay_done') {
        if (expectsReplayDone && msg.from === replayCursor && msg.through === replayThrough && Array.isArray(msg.missing)) {
          if (deliveryCheckpoint) {
            expectsReplayDone = false;
            deliveryCheckpoint.finishReplay(msg);
          }
          else finishReplay(msg.through, msg.missing);
        }
      } else if (msg.type === 'response') {
        streamCallbacks.delete(msg.requestId); // 这条请求已经有最终结果了，流式回调不用再挂着
        const p = pending.get(msg.requestId);
        if (!p) return;
        pending.delete(msg.requestId);
        clearTimeout(p.disconnectTimer);
        clearTimeout(p.rpcTimer);
        if (p.recoverable && !p.deferAck) socket.write(encodeFrame({ type: 'ack_ask', requestId: msg.requestId, context: p.context }));
        if (msg.ok || p.preserveResponse) { p.resolve(msg); return; }
        const error = deserializeEngineError(msg);
        error.engineResponseKnown = true;
        p.reject(error);
      } else if (msg.type === 'event') {
        if (deliveryCheckpoint) deliveryCheckpoint.observe(msg, line);
        else observeEventId(msg.eventId);
        // chunk 阶段除了走通用的 onEvent（终端旁观所有对话用），如果这条请求
        // 正是本客户端自己发起、且要了流式回调，还要额外精确投递给那一个回调——
        // 两条路互不排斥，靠 requestId 精确匹配，不靠猜
        if (msg.phase === 'chunk') {
          const cb = streamCallbacks.get(msg.requestId);
          if (cb) cb({ kind: msg.kind, text: msg.text });
        }
        onEvent(msg);
      } else if (msg.type === 'notify') {
        // notify 复用了 event 的 eventId 序列（同一份 replay 日志），但语义上不是
        // 一轮问答的过程性状态，单独分发给 onNotify，不跟 onEvent 混在一起
        if (deliveryCheckpoint) { deliveryCheckpoint.notify(msg, line); return; }
        observeEventId(msg.eventId);
        const key = Number.isSafeInteger(msg.eventId) ? JSON.stringify([msg.eventId, msg.at ?? null]) : null;
        if (key !== null && recentNotifications.has(key)) return;
        const failed = error => {
          const outcome = error?.deliveryOutcome === 'unknown' || error?.telegramDeliveryUnknown || error?.toolSideEffects ? 'unknown' : 'failed-or-unconfirmed';
          log(`[daemon-notify] event=${Number.isSafeInteger(msg.eventId) ? msg.eventId : 'unknown'} delivery=${outcome}; delivery unconfirmed; a repeated frame with the same event id will be delivered again`);
        };
        try {
          Promise.resolve(onNotify(msg.text)).then(delivered => {
            if (key === null || delivered === false) return;
            recentNotifications.add(key);
            if (recentNotifications.size > 1000) recentNotifications.delete(recentNotifications.values().next().value);
          }, failed);
        } catch (error) { failed(error); }
      }
    });

    socket.on('close', () => {
      deliveryCheckpoint?.disconnect?.();
      connected = false;
      if (closed || firstConnectTimedOut) return;
      for (const [requestId, p] of pending) {
        if (!p.recoverable) {
          pending.delete(requestId);
          clearTimeout(p.rpcTimer);
          p.reject(new Error('daemon 连接已断开'));
          continue;
        }
        if (!p.disconnectTimer) p.disconnectTimer = setTimeout(() => {
          if (!pending.delete(requestId)) return;
          const error = new Error(`daemon 断线恢复超时，原请求结果未知：${requestId}`);
          error.code = 'ENGINE_RECOVERY_PENDING'; error.pauseRetry = true; error.toolSideEffects = true; error.requestId = requestId; error.requestContext = p.context;
          p.reject(error);
        }, connectTimeoutMs);
      }
      if (!everConnected) {
        if (Date.now() >= firstConnectDeadline) {
          expireFirstConnect();
          return; // 首次连接彻底放弃，不再重试——问题已经通过 reject 暴露给调用方
        }
        setTimeout(() => { if (!closed && !firstConnectTimedOut) attemptConnect(true); }, reconnectDelayMs);
        return;
      }
      // 已经成功连过至少一次：断线不是终点，给"这段空窗期"新开一个 pending promise
      // 让在途的 ask() 等方法排队等，重连成功后自然继续，不用调用方做任何事
      if (readySettled) newReadyPromise();
      setTimeout(() => {
        if (closed) return;
        if (!reconnectNotified) { reconnectNotified = true; onReconnect(); }
        attemptConnect(true);
      }, reconnectDelayMs);
    });
    socket.on('error', (error) => log(`[${runtimeName('agentKey')}-engine-client] socket error: ${diagnosticError(error)}`));
  }

  attemptConnect(false);

  // requestId 在发送前就分配好（不是等 Promise executor 里才生成），这样 ask()
  // 能在发送请求的同一时刻把 onChunk 按这同一个 requestId 注册进 streamCallbacks，
  // 不会跟第一条 chunk 事件的到达产生时序竞争
  function sendRequest(op, extra = {}, onRequestStart = null, preserveResponse = false) {
    if (closed) return { requestId: null, promise: Promise.reject(new Error('client 已关闭')) };
    const requestId = `${requestIdPrefix}-${nextRequestSeq++}`;
    const promise = currentReady.then(() => new Promise((resolve, reject) => {
      if (closed) { reject(new Error('client 已关闭')); return; }
      if (!connected || !socket || socket.destroyed) { reject(new Error('daemon 连接已断开')); return; }
      let line;
      try {
        line = encodeFrame({ type: 'request', requestId, op, source, ...(op === 'ask' ? { recoverable: true } : {}), ...extra });
        if (Buffer.byteLength(line) - 1 > MAX_ENGINE_REQUEST_BYTES) {
          throw Object.assign(new Error(`引擎请求超过 ${MAX_ENGINE_REQUEST_BYTES} 字节`), {
            code: runtimeName('inputCapacityError'), manualRetryOnly: true,
          });
        }
        onRequestStart?.(requestId, extra.context || null);
      }
      catch (error) { reject(error); return; }
      const longAdminOps = new Set(['begin_agy_enrollment', 'read_agy_enrollment', 'submit_agy_enrollment_code', 'cancel_agy_enrollment', 'set_agy_account', 'refresh_agy_usage']);
      const entry = { resolve, reject, preserveResponse, recoverable: op === 'ask', context: extra.context || null,
        disconnectTimer: null, rpcTimer: null, deferAck: Boolean(onRequestStart) };
      if (op !== 'ask' && !longAdminOps.has(op) && Number(rpcTimeoutMs) > 0) {
        entry.rpcTimer = setTimeout(() => {
          if (!pending.delete(requestId)) return;
          reject(Object.assign(new Error(`daemon RPC 超时 (${op}, ${rpcTimeoutMs}ms)`), { code: 'ENGINE_RPC_TIMEOUT' }));
        }, Number(rpcTimeoutMs));
        entry.rpcTimer.unref?.();
      }
      pending.set(requestId, entry);
      try { socket.write(line); } catch (error) {
        clearTimeout(entry.rpcTimer); pending.delete(requestId); reject(error);
      }
    }));
    return { requestId, promise };
  }

  function enrollmentRequest(op, payload, requestContext) {
    const context = normalizeRequestContext(requestContext || {}, { allowLegacy: false });
    return sendRequest(op, { payload, context }, null, true).promise.then(({ ok, enrollment, error, message }) => (
      ok ? { ok, enrollment } : { ok, error, message, ...(enrollment ? { enrollment } : {}) }
    ));
  }

  return {
    mode: 'daemon-client',
    get ready() { return currentReady; },
    isTripped: () => connected ? tripped : undefined,
    notificationIssue: () => connected ? notificationIssue : '连接未就绪，状态未知',
    // onChunk 是可选的流式分段回调——传了就告诉 daemon 这条请求要 stream:true，
    // daemon 那边才会真的把 onChunk 接进 OpenRouterClient；不传就是原来的
    // 一次性返回，跟以前完全一样（群聊走这条）
    ask: (parts, priority = 10, onChunk, requestContext = null, onResultMeta = null, onRequestStart = null) => {
      const context = normalizeRequestContext(
        requestContext || defaultRequestContext || { source, trustZone: source === 'terminal' ? 'terminal' : '' },
        { allowLegacy: source !== 'telegram' },
      );
      const { requestId, promise } = sendRequest('ask', {
        payload: { parts: validateParts(parts) }, context, priority, stream: Boolean(onChunk),
      }, onRequestStart);
      if (onChunk) streamCallbacks.set(requestId, onChunk);
      return promise.then((msg) => { onResultMeta?.(msg.resultMeta); return msg.assistant; })
        .finally(() => streamCallbacks.delete(requestId));
    },
    recoverAsk: (requestId, requestContext, { deferAck = false } = {}) => {
      const context = normalizeRequestContext(requestContext || defaultRequestContext || {}, { allowLegacy: source !== 'telegram' });
      let timer;
      const unavailable = new Promise((_, reject) => { timer = setTimeout(() => {
        const error = new Error(`daemon 仍不可用，等待查询原请求：${requestId}`);
        error.code = 'ENGINE_RECOVERY_PENDING'; error.pauseRetry = true; error.toolSideEffects = true;
        error.requestId = requestId; error.requestContext = context; reject(error);
      }, connectTimeoutMs); });
      return Promise.race([currentReady, unavailable]).finally(() => clearTimeout(timer)).then(() => new Promise((resolve, reject) => {
        if (closed) { reject(new Error('client 已关闭')); return; }
        if (!recoverySupported) {
          const error = new Error(`daemon 不支持原请求查询，结果需核对：${requestId}`);
          error.manualRetryOnly = true; error.toolSideEffects = true; error.requestId = requestId;
          reject(error); return;
        }
        if (pending.has(requestId)) { reject(new Error('原请求仍在恢复中')); return; }
        pending.set(requestId, { resolve, reject, recoverable: true, context, disconnectTimer: null, deferAck });
        socket.write(encodeFrame({ type: 'recover_ask', requestId, context }));
      })).then(msg => ({ assistant: msg.assistant, resultMeta: msg.resultMeta, ...(Array.isArray(msg.chunks) ? { chunks: msg.chunks } : {}) }));
    },
    ackAsk: (requestId, context) => {
      if (!connected || !recoverySupported || closed) return false;
      socket.write(encodeFrame({ type: 'ack_ask', requestId, context }));
      return true;
    },
    heartbeatRequest: (op, payload, requestContext) => {
      if (typeof op !== 'string' || !op.startsWith('heartbeat_')) throw new Error('Invalid heartbeat operation');
      return sendRequest(op, { payload, context: normalizeRequestContext(requestContext, { allowLegacy: false }) })
        .promise.then(msg => msg.result);
    },
    // 引擎可能已经先退了（停引擎会连带停桥）。原来这里无限等重连，桥卡满 90 秒被强杀，
    // 这段时间谁的消息都不收。连不上就跳过；连着就最多等 timeoutMs，等不到也照常往下排空。
    beginMaintenance: (requestContext, { timeoutMs = 15000 } = {}) => {
      if (!connected) return Promise.resolve({ skipped: 'engine_unavailable' });
      const request = sendRequest('heartbeat_maintenance', {
        context: normalizeRequestContext(requestContext, { allowLegacy: false }),
      }).promise.then(msg => msg.result, error => ({ skipped: 'failed', error: error.message }));
      let timer = null;
      const timeout = new Promise(resolve => {
        timer = setTimeout(() => resolve({ skipped: 'timeout' }), timeoutMs);
        timer.unref?.();
      });
      return Promise.race([request, timeout]).finally(() => clearTimeout(timer));
    },
    // 新桥起来调一次：上一只桥停的时候把引擎切进了维护态、引擎自己没停，就在这里解除。
    endMaintenance: (requestContext) => sendRequest('heartbeat_maintenance_end', {
      context: normalizeRequestContext(requestContext, { allowLegacy: false }),
    }).promise.then(msg => msg.result),
    resetConversation: (requestContext = defaultRequestContext) => sendRequest('reset', {
      context: normalizeRequestContext(requestContext || {}, { allowLegacy: false }),
    }).promise.then((msg) => msg.previous),
    rewindLastTurn: (requestContext = defaultRequestContext) => sendRequest('rewind', {
      context: normalizeRequestContext(requestContext || {}, { allowLegacy: false }),
    }).promise.then((msg) => ({ found: Boolean(msg.found), user: msg.user, assistant: msg.assistant, reason: msg.reason })),
    initConversation: (summary, requestContext = defaultRequestContext) => sendRequest('init', {
      payload: { summary },
      context: normalizeRequestContext(requestContext || {}, { allowLegacy: false }),
    }).promise.then(() => {}),
    replaceConversation: (summary, requestContext = defaultRequestContext) => sendRequest('replace', {
      payload: { summary },
      context: normalizeRequestContext(requestContext || {}, { allowLegacy: false }),
    }).promise.then((msg) => msg.previous),
    // 渠道管理（模型设置命令）
    probeModel: (model, requestContext = defaultRequestContext) => sendRequest('probe_model', {
      payload: { model },
      context: normalizeRequestContext(requestContext || {}, { allowLegacy: false }),
    }).promise.then((msg) => ({ ok: Boolean(msg.ok), error: msg.error || null })),
    setModel: (target, model, requestContext = defaultRequestContext, { persist = false, presetStation } = {}) => sendRequest('set_model', {
      payload: { target, model, ...(persist ? { persist, presetStation } : {}) },
      context: normalizeRequestContext(requestContext || {}, { allowLegacy: false }),
    }).promise.then((msg) => ({ target: msg.target, model: msg.model,
      ...(msg.persistence ? { persistence: msg.persistence } : {}) })),
    beginAgyEnrollment: (context = defaultRequestContext) => enrollmentRequest('begin_agy_enrollment', {}, context),
    readAgyEnrollment: (enrollmentId, context = defaultRequestContext) => enrollmentRequest('read_agy_enrollment', { enrollmentId }, context),
    submitAgyEnrollmentCode: (enrollmentId, code, context = defaultRequestContext) =>
      enrollmentRequest('submit_agy_enrollment_code', { enrollmentId, code }, context),
    cancelAgyEnrollment: (enrollmentId, context = defaultRequestContext) => enrollmentRequest('cancel_agy_enrollment', { enrollmentId }, context),
    // （后端设置命令）：切主回复后端（owner = 'api' | 'agy'）。
    // 引擎返回的描述对象是摊平在响应里的，这里去掉信封字段只留描述；出错由 sendRequest 的 reject 带回引擎的错误文字。
    setMainBackend: (owner, requestContext = defaultRequestContext) => sendRequest('set_main_backend', {
      payload: { owner },
      context: normalizeRequestContext(requestContext || {}, { allowLegacy: false }),
    }).promise.then((msg) => { const { type, requestId, ok, ...result } = msg; void type; void requestId; void ok; return result; }),
    // 三路开关：某条车道（lane = 'heartbeat' | 'group'）走 api 还是 agy。返回值与 describe_models.agyMain 同形，另带 previous。
    setLaneBackend: (lane, owner, requestContext = defaultRequestContext) => sendRequest('set_lane_backend', {
      payload: { lane, owner },
      context: normalizeRequestContext(requestContext || {}, { allowLegacy: false }),
    }).promise.then((msg) => { const { type, requestId, ok, ...result } = msg; void type; void requestId; void ok; return result; }),
    // 多号自动换号：手动换到池里的某个号。返回 { active, previous, unchanged }；没换成由 sendRequest 的 reject 带回原因。
    setAgyAccount: (accountId, requestContext = defaultRequestContext) => sendRequest('set_agy_account', {
      payload: { accountId },
      context: normalizeRequestContext(requestContext || {}, { allowLegacy: false }),
    }).promise.then((msg) => { const { type, requestId, ok, ...result } = msg; void type; void requestId; void ok; return result; }),
    // 额度读数（面板「刷新额度」）：查一次现役号。返回 { ok, error }；查询本身失败不 reject，没开号池或读数没开才 reject。
    refreshAgyUsage: (requestContext = defaultRequestContext) => sendRequest('refresh_agy_usage', {
      context: normalizeRequestContext(requestContext || {}, { allowLegacy: false }),
    }).promise.then((msg) => ({ ok: msg.usageOk === true, error: msg.usageError || null })),
    // 阶段 2（/model）：换 agy 模型。返回值与 describe_models.agyMain 同形，另带 previous / applied / applyError。
    setAgyModel: (modelId, requestContext = defaultRequestContext) => sendRequest('set_agy_model', {
      payload: { modelId: modelId ?? null },
      context: normalizeRequestContext(requestContext || {}, { allowLegacy: false }),
    }).promise.then((msg) => { const { type, requestId, ok, ...result } = msg; void type; void requestId; void ok; return result; }),
    // 阶段 2：补录（只给 tools/import-agy-conversation.cjs）。dryRun 缺省为 true，要真写必须显式传 false。
    importTurns: (turns, { dryRun = true } = {}, requestContext = defaultRequestContext) => sendRequest('import_turns', {
      payload: { turns, dryRun: dryRun !== false },
      context: normalizeRequestContext(requestContext || {}, { allowLegacy: false }),
    }).promise.then((msg) => ({ dryRun: Boolean(msg.dryRun), results: Array.isArray(msg.results) ? msg.results : [] })),
    // （站内换模型）：拉取站上实时模型列表
    listModels: (station, requestContext = defaultRequestContext) => sendRequest('list_models', {
      payload: { station },
      context: normalizeRequestContext(requestContext || {}, { allowLegacy: false }),
    }).promise.then((msg) => ({
      ok: Boolean(msg.ok), error: msg.error || null, station: msg.station || null, models: msg.models || [],
    })),
    readSwitchHistory: ({ cursor, limit } = {}, requestContext = defaultRequestContext) => sendRequest('read_switch_history', {
      payload: { cursor, limit },
      context: normalizeRequestContext(requestContext || {}, { allowLegacy: false }),
    }).promise.then(({ events, nextCursor }) => ({ events, nextCursor })),
    describeModels: (requestContext = defaultRequestContext) => sendRequest('describe_models', {
      context: normalizeRequestContext(requestContext || {}, { allowLegacy: false }),
    }).promise.then((msg) => msg),
    maintainMemoryCards: (maxSteps = 1, requestContext = defaultRequestContext) => sendRequest('maintain_memory', {
      payload: { maxSteps },
      context: normalizeRequestContext(requestContext || {}, { allowLegacy: false }),
    }).promise.then((msg) => msg.result),
    maintainSemanticMemory: (maxSteps = 1, requestContext = defaultRequestContext) => sendRequest('maintain_semantic_memory', {
      payload: { maxSteps },
      context: normalizeRequestContext(requestContext || {}, { allowLegacy: false }),
    }).promise.then((msg) => msg.result),
    queueSemanticPartialReview: (packetId, requestContext = defaultRequestContext) => sendRequest('queue_semantic_partial_review', {
      payload: { packetId },
      context: normalizeRequestContext(requestContext || {}, { allowLegacy: false }),
    }).promise.then((msg) => msg.result),
    invalidateMemoryCards: (targets, reason, requestContext = defaultRequestContext) => sendRequest('invalidate_memory', {
      payload: { targets, reason },
      context: normalizeRequestContext(requestContext || {}, { allowLegacy: false }),
    }).promise.then((msg) => msg.result),
    pauseNotifications: () => deliveryCheckpoint?.stopIntake?.(),
    close() {
      closed = true;
      clearTimeout(firstConnectTimer);
      failAllPending('client 已关闭');
      if (!readySettled) currentReject(new Error('client 已关闭'));
      streamCallbacks.clear();
      try { rl.close(); } catch (_) {}
      try { socket.destroy(); } catch (_) {}
      return deliveryCheckpoint?.close();
    },
  };
}

module.exports = { createAgentEngineClient };

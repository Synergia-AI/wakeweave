// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError, OwnerAclError } = require('../../core/contracts/diagnostic-error.cjs');

const { normalizeRequestContext } = require('../../core/turn/request-context.js');
const { serializeEngineError } = require('../../core/contracts/engine-error-contract.js');
const { enrollmentCommands } = require('./agy-enrollment-engine-op.js');
const SEMANTIC_PACKET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$/;

function createEngineRpc({ getEngine, managementOwners, respond, handleAsk }) {
  function authorizeManagement(msg) {
    // 换号和额度操作直接使用授权异常的文案，先在这里去掉请求校验中拼入的字段。
    let context;
    try { context = normalizeRequestContext(msg.context || {}, { allowLegacy: false }); }
    catch { throw new Error('操作失败'); }
    if (context.trustZone === 'terminal') return context;
    if (context.trustZone === 'dm' && context.senderId && managementOwners.has(context.senderId)) return context;
    throw new OwnerAclError();
  }

  // 换会话命令走的 reset/init 不产生对话轮次，不进 event 广播流——它们是会话管理
  // 操作，不是一次问答；terminal/bridge 都可能发起，谁发起就回给谁
  function handleReset(socket, msg) {
    let context;
    try { context = authorizeManagement(msg); } catch (error) {
      respond(socket, msg.requestId, false, { error: diagnosticError(error) });
      return;
    }
    return getEngine().resetConversation(context)
      .then((previous) => respond(socket, msg.requestId, true, { previous }))
      .catch((error) => respond(socket, msg.requestId, false, { error: diagnosticError(error) }));
  }

  function handleInit(socket, msg) {
    const summary = msg.payload?.summary;
    let context;
    try { context = authorizeManagement(msg); } catch (error) {
      respond(socket, msg.requestId, false, { error: diagnosticError(error) });
      return;
    }
    return getEngine().initConversation(summary, context)
      .then(() => respond(socket, msg.requestId, true))
      .catch((error) => respond(socket, msg.requestId, false, { error: diagnosticError(error) }));
  }

  function handleReplace(socket, msg) {
    const summary = msg.payload?.summary;
    let context;
    try { context = authorizeManagement(msg); } catch (error) {
      respond(socket, msg.requestId, false, { error: diagnosticError(error) });
      return;
    }
    const replace = typeof getEngine().replaceConversation === 'function'
      ? getEngine().replaceConversation(summary, context)
      : Promise.resolve(getEngine().resetConversation(context)).then(async (previous) => {
        if (summary) await getEngine().initConversation(summary, context);
        return previous;
      });
    return Promise.resolve(replace)
      .then((previous) => respond(socket, msg.requestId, true, { previous }))
      .catch((error) => respond(socket, msg.requestId, false, { error: diagnosticError(error) }));
  }

  // 跟 handleReset 同款：会话管理操作，不产生对话轮次，不进 event 广播流
  function handleRewind(socket, msg) {
    let context;
    try { context = authorizeManagement(msg); } catch (error) {
      respond(socket, msg.requestId, false, { error: diagnosticError(error) });
      return;
    }
    return getEngine().rewindLastTurn(context)
      .then((result) => respond(socket, msg.requestId, true, result))
      .catch((error) => respond(socket, msg.requestId, false, { error: diagnosticError(error) }));
  }

  // 渠道管理（模型设置命令）：探活+热切换+查看，都是会话外操作
  function handleProbeModel(socket, msg) {
    try { authorizeManagement(msg); } catch (error) {
      respond(socket, msg.requestId, false, { error: diagnosticError(error) });
      return;
    }
    const model = String(msg.payload?.model || '').trim();
    if (!model) { respond(socket, msg.requestId, false, { error: '缺少 model' }); return; }
    return Promise.resolve(getEngine().probeModel(model, msg.context || msg))
      .then((result) => respond(socket, msg.requestId, true, result))
      .catch((error) => respond(socket, msg.requestId, false, { error: diagnosticError(error) }));
  }

  function handleSetModel(socket, msg) {
    try { authorizeManagement(msg); } catch (error) {
      respond(socket, msg.requestId, false, { error: diagnosticError(error) });
      return;
    }
    const target = msg.payload?.target === 'group' ? 'group' : 'main';
    const model = msg.payload?.model ?? null;
    const engine = getEngine();
    return Promise.resolve(engine.setModel(target, model, msg.context || msg))
      .then((result) => {
        const persistence = msg.payload?.persist === true
          ? engine.persistSelectedModel?.(target, model, msg.payload?.presetStation) : undefined;
        return respond(socket, msg.requestId, true, persistence ? { ...result, persistence } : result);
      })
      .catch((error) => respond(socket, msg.requestId, false, { error: diagnosticError(error) }));
  }

  // 切主回复后端（payload.owner = 'api' | 'agy'），给终端和以后的 TG 管理命令用
  function handleSetMainBackend(socket, msg) {
    try { authorizeManagement(msg); } catch (error) {
      respond(socket, msg.requestId, false, { error: diagnosticError(error) });
      return;
    }
    const owner = msg.payload?.owner;
    if (typeof getEngine().setMainBackend !== 'function') { respond(socket, msg.requestId, false, { error: '当前 engine 不支持切主回复后端' }); return; }
    if (owner !== 'api' && owner !== 'agy') { respond(socket, msg.requestId, false, { error: 'owner 只能是 api 或 agy' }); return; }
    return Promise.resolve(getEngine().setMainBackend(owner, msg.context || msg))
      .then((result) => respond(socket, msg.requestId, true, result))
      .catch((error) => respond(socket, msg.requestId, false, { error: diagnosticError(error) }));
  }

  // 三路开关：某条车道走 api 还是 agy（payload.lane = 'heartbeat' | 'group'，payload.owner = 'api' | 'agy'）
  function handleSetLaneBackend(socket, msg) {
    try { authorizeManagement(msg); } catch (error) {
      respond(socket, msg.requestId, false, { error: diagnosticError(error) });
      return;
    }
    const lane = msg.payload?.lane;
    const owner = msg.payload?.owner;
    if (typeof getEngine().setLaneBackend !== 'function') { respond(socket, msg.requestId, false, { error: '当前 engine 不支持切车道后端' }); return; }
    if (lane !== 'heartbeat' && lane !== 'group') { respond(socket, msg.requestId, false, { error: 'lane 只能是 heartbeat 或 group' }); return; }
    if (owner !== 'api' && owner !== 'agy') { respond(socket, msg.requestId, false, { error: 'owner 只能是 api 或 agy' }); return; }
    return Promise.resolve(getEngine().setLaneBackend(lane, owner, msg.context || msg))
      .then((result) => respond(socket, msg.requestId, true, result))
      .catch((error) => respond(socket, msg.requestId, false, { error: diagnosticError(error) }));
  }

  // 阶段 2：换 agy 模型（payload.modelId = 允许清单里的一个，或 null / 'default' 回配置默认）
  function handleSetAgyModel(socket, msg) {
    try { authorizeManagement(msg); } catch (error) {
      respond(socket, msg.requestId, false, { error: diagnosticError(error) });
      return;
    }
    if (typeof getEngine().setAgyModel !== 'function') { respond(socket, msg.requestId, false, { error: '当前 engine 不支持换 agy 模型' }); return; }
    const modelId = msg.payload?.modelId ?? null;
    if (modelId !== null && typeof modelId !== 'string') { respond(socket, msg.requestId, false, { error: 'modelId 要是字符串或 null' }); return; }
    return Promise.resolve(getEngine().setAgyModel(modelId, msg.context || msg))
      .then((result) => respond(socket, msg.requestId, true, result))
      .catch((error) => respond(socket, msg.requestId, false, {
        error: diagnosticError(error),
        ...(error?.code === 'AGY_MODEL_NOT_ALLOWED' ? { code: error.code } : {}),
      }));
  }

  // 阶段 2：补录一段不经桥发生的对话（只给 tools/import-agy-conversation.cjs）
  function handleImportTurns(socket, msg) {
    try { authorizeManagement(msg); } catch (error) {
      respond(socket, msg.requestId, false, { error: diagnosticError(error) });
      return;
    }
    if (typeof getEngine().importTurns !== 'function') { respond(socket, msg.requestId, false, { error: '当前 engine 不支持补录' }); return; }
    const turns = msg.payload?.turns;
    const dryRun = msg.payload?.dryRun !== false; // 没写明 dryRun:false 一律当演练
    return Promise.resolve(getEngine().importTurns(turns, { dryRun }, msg.context || msg))
      .then((result) => respond(socket, msg.requestId, true, result))
      .catch((error) => respond(socket, msg.requestId, false, { error: diagnosticError(error) }));
  }

  // （站内换模型）：拉取站上实时模型列表
  function handleListModels(socket, msg) {
    try { authorizeManagement(msg); } catch (error) {
      respond(socket, msg.requestId, false, { error: diagnosticError(error) });
      return;
    }
    const station = String(msg.payload?.station || '').trim();
    return Promise.resolve(getEngine().listModels(station, msg.context || msg))
      .then((result) => respond(socket, msg.requestId, true, result))
      .catch((error) => respond(socket, msg.requestId, false, { error: diagnosticError(error) }));
  }

  function handleGetThoughtDelivery(socket, msg) {
    try { authorizeManagement(msg); } catch (error) {
      respond(socket, msg.requestId, false, { error: diagnosticError(error) });
      return;
    }
    if (typeof getEngine().getThoughtDelivery !== 'function') {
      respond(socket, msg.requestId, false, { error: '当前 engine 不支持思考推送配置' });
      return;
    }
    try {
      respond(socket, msg.requestId, true, { thoughtDelivery: getEngine().getThoughtDelivery(msg.context || msg) });
    } catch (error) {
      respond(socket, msg.requestId, false, { error: diagnosticError(error) });
    }
  }

  function handleSetThoughtDelivery(socket, msg) {
    try { authorizeManagement(msg); } catch (error) {
      respond(socket, msg.requestId, false, { error: diagnosticError(error) });
      return;
    }
    if (typeof getEngine().setThoughtDelivery !== 'function') {
      respond(socket, msg.requestId, false, { error: '当前 engine 不支持思考推送配置' });
      return;
    }
    try {
      const result = getEngine().setThoughtDelivery(msg.payload, msg.context || msg);
      respond(socket, msg.requestId, true, { thoughtDelivery: result });
    } catch (error) {
      respond(socket, msg.requestId, false, { error: diagnosticError(error) });
    }
  }

  function handleDescribeModels(socket, msg) {
    try { authorizeManagement(msg); } catch (error) {
      respond(socket, msg.requestId, false, { error: diagnosticError(error) });
      return;
    }
    try {
      respond(socket, msg.requestId, true, getEngine().describeModels() || {});
    } catch (error) {
      respond(socket, msg.requestId, false, { error: diagnosticError(error) });
    }
  }

  function handleReadSwitchHistory(socket, msg) {
    try {
      const context = authorizeManagement(msg);
      respond(socket, msg.requestId, true, getEngine().readSwitchHistory(msg.payload || {}, context));
    } catch (error) {
      respond(socket, msg.requestId, false, { error: diagnosticError(error) });
    }
  }

  function handleMaintainMemory(socket, msg) {
    let context;
    try { context = authorizeManagement(msg); } catch (error) {
      respond(socket, msg.requestId, false, { error: diagnosticError(error) });
      return;
    }
    if (typeof getEngine().maintainMemoryCards !== 'function') {
      respond(socket, msg.requestId, false, { error: '当前 engine 不支持分层记忆维护' });
      return;
    }
    const maxSteps = msg.payload?.maxSteps;
    return Promise.resolve(getEngine().maintainMemoryCards(maxSteps, context))
      .then((result) => respond(socket, msg.requestId, true, { result }))
      .catch((error) => respond(socket, msg.requestId, false, { error: diagnosticError(error) }));
  }

  function handleMaintainSemanticMemory(socket, msg) {
    let context;
    try { context = authorizeManagement(msg); } catch (error) {
      respond(socket, msg.requestId, false, { error: diagnosticError(error) });
      return;
    }
    if (typeof getEngine().maintainSemanticMemory !== 'function') {
      respond(socket, msg.requestId, false, { error: '当前 engine 不支持可核验记忆维护' });
      return;
    }
    const maxSteps = msg.payload?.maxSteps;
    return Promise.resolve(getEngine().maintainSemanticMemory(maxSteps, context))
      .then((result) => respond(socket, msg.requestId, true, { result }))
      .catch((error) => respond(socket, msg.requestId, false, { error: diagnosticError(error) }));
  }

  function handleQueueSemanticPartialReview(socket, msg) {
    let context;
    try { context = authorizeManagement(msg); } catch (error) {
      respond(socket, msg.requestId, false, { error: diagnosticError(error) });
      return;
    }
    if (typeof getEngine().queueSemanticPartialReview !== 'function') {
      respond(socket, msg.requestId, false, { error: '当前 engine 不支持历史 partial 复核排队' });
      return;
    }
    const packetId = String(msg.payload?.packetId || '').trim();
    if (!SEMANTIC_PACKET_ID_PATTERN.test(packetId)) {
      respond(socket, msg.requestId, false, { error: 'packetId 为空、过长或包含非法字符' });
      return;
    }
    return Promise.resolve(getEngine().queueSemanticPartialReview(packetId, context))
      .then((result) => respond(socket, msg.requestId, true, { result }))
      .catch((error) => respond(socket, msg.requestId, false, { error: diagnosticError(error) }));
  }

  function handleInvalidateMemory(socket, msg) {
    let context;
    try { context = authorizeManagement(msg); } catch (error) {
      respond(socket, msg.requestId, false, { error: diagnosticError(error) });
      return;
    }
    if (typeof getEngine().invalidateMemoryCards !== 'function') {
      respond(socket, msg.requestId, false, { error: '当前 engine 不支持记忆卡重建标记' });
      return;
    }
    const targets = msg.payload?.targets;
    const reason = msg.payload?.reason;
    return Promise.resolve(getEngine().invalidateMemoryCards(targets, reason, context))
      .then((result) => respond(socket, msg.requestId, true, { result }))
      .catch((error) => respond(socket, msg.requestId, false, { error: diagnosticError(error) }));
  }

  const commands = new Map([
    ...enrollmentCommands({ getEngine, authorizeManagement, respond }),
    ['reset', handleReset],
    ['init', handleInit],
    ['replace', handleReplace],
    ['rewind', handleRewind],
    ['probe_model', handleProbeModel],
    ['set_model', handleSetModel],
    ['set_main_backend', handleSetMainBackend],
    ['set_agy_model', handleSetAgyModel],
    ['set_lane_backend', handleSetLaneBackend],
    ['get_thought_delivery', handleGetThoughtDelivery],
    ['set_thought_delivery', handleSetThoughtDelivery],
    ['ask', handleAsk],
    ['set_agy_account', (socket, msg) => require('./agy-account-engine-op.js').handleSetAgyAccount({ realEngine: getEngine(), authorizeManagement, respond }, socket, msg)],
    ['refresh_agy_usage', (socket, msg) => require('./agy-account-engine-op.js').handleRefreshAgyUsage({ realEngine: getEngine(), authorizeManagement, respond }, socket, msg)],
    ['import_turns', handleImportTurns],
    ['describe_models', handleDescribeModels],
    ['read_switch_history', handleReadSwitchHistory],
    ['list_models', handleListModels],
    ['maintain_memory', handleMaintainMemory],
    ['maintain_semantic_memory', handleMaintainSemanticMemory],
    ['queue_semantic_partial_review', handleQueueSemanticPartialReview],
    ['invalidate_memory', handleInvalidateMemory],
  ]);

  function handleRequest(socket, msg) {
    const op = msg.op || 'ask';
    if (op.startsWith('heartbeat_')) {
      try {
        const result = require('./engine-heartbeat-link.js').heartbeatRpc(getEngine(), [...managementOwners], op,
          msg.payload || {}, { ...msg.context, source: msg.source });
        return Promise.resolve(result).then(value => respond(socket, msg.requestId, true, { result: value }))
          .catch(error => respond(socket, msg.requestId, false, serializeEngineError(error)));
      } catch (error) { respond(socket, msg.requestId, false, serializeEngineError(error)); }
      return;
    }
    const handle = commands.get(op);
    if (!handle) {
      respond(socket, msg.requestId, false, { code: 'UNKNOWN_ENGINE_OP', message: `未知引擎操作：${op}` });
      return;
    }
    return handle(socket, msg);
  }

  return handleRequest;
}

module.exports = { createEngineRpc };

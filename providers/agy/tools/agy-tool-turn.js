// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
const { runtimeName } = require('../../../core/contracts/runtime-identity.cjs');
const { toolEffectOutcome } = require('../../../core/contracts/tool-effects-contract.js');

/*
 * agy-tool-turn.js —— 一轮里经 MCP 执行引擎工具的那本账（从 agy-main-executor.js 拆出，行为不变）
 *
 * 一轮的账（createToolTurn 造的 turn 对象）就是这块的状态：放行名单、排队链、在途/已执行的调用、副作用记账、缓存、查重。
 * 执行器只持有「此刻开着的是哪一本」（this.toolTurn）和上一本的车道（this.lastToolLane），开门、关门由它做。
 * 依赖：deps.host（_executeToolCall、toolResultLedger、ownerIds）、deps.log、deps.toolsConfig（结果截断、图大小上限）。
 * 和 openrouter-client.js _runToolLoop 逐项对齐的地方照原注释保留。
 *
 * 下面这段是原 agy-main-executor.js 文件头里工具通道的说明，原样搬过来（_handleToolCall、_runOneTool 现在是这里的
 * handleToolCall、runOneTool；_redoAfterTools 在 agy-redo-after-tools.js；权限判断在 agy-tool-catalog.js toolPermission）：
 *
 * 工具通道（agyMain.tools.enabled 为真时）：引擎原有的工具经 MCP 交给 agy。
 *   通道：agy 拉起 agy-tools-mcp-shim.cjs（stdio MCP）→ 本机回环 TCP → agy-tool-bridge.js → 这里的 _handleToolCall。
 *   权限：只有「此刻有一个 agy 本轮在途、这个工具在这一轮 ask() 算出的 activeTools 里、不在排除名单」才执行；
 *     ACP 权限钩子按同一个判断答 allow/deny，桥收到调用时再判一遍。
 *   执行：_runOneTool 逐项照 openrouter-client.js 的 _runToolLoop 里「一次工具调用」前后做的事（副作用判定、
 *     本轮缓存、账本 begin/complete、toolEffects 记账、画图槽位和审图、网页证据），最后调宿主的 _executeToolCall，
 *     工具对象就是 ask() 里那份 activeTools（已经过 communication.decorateTool），所以「只准备稿件」等语义不变。
 *   第一稿不能用（被打回/为空/出错）而这一轮已经执行过引擎工具：不整轮重做，见 _redoAfterTools——
 *     把已经执行的调用和结果按 _runToolLoop 的格式接在同一份 messages 后面交给 API 续写；
 *     有副作用时不给 API 任何工具（走引擎现成的「工具往来转成资料、仅正文」那一套），副作用绝不再做一遍；
 *     API 也写不出来时，照 _runToolLoop 收口失败的老办法回一句如实的未完成回执。
 *     （这份候选交回 ask() 后还要过 _stabilizeCandidate / _repairResponseContract，那里再抛错的话
 *     ask() 只标 manualRetryOnly 并发 bridge-status，这一轮主人收不到回复——和 API 路径的老行为一样，不是保证。）
 *   tools.enabled 为假：和 v2 完全一样（规则文字说「没接上」、mcpServers 为空、权限一律拒绝、不起监听）。
 *
 */

const { createHash } = require('node:crypto');
const { isOwnerAgentToolTurn } = require('../../../tools/agent-tools.js');
const { heartbeatBoundary } = require('../../../core/turn/heartbeat-context.js');
const { laneOf } = require('../executor/agy-lanes.js');
const { HEARTBEAT_TOOL_ALIASES, HEARTBEAT_ALIAS_REAL } = require('./agy-tool-catalog.js');

// 和 openrouter-client.js 的 _runToolLoop 判「这个调用有没有副作用」用的同一张只读名单（那边是行内数组、没有导出；
// test/agy-tools-bridge.test.cjs 会读源码核对两边一字不差）。名单外、注册过的工具一律按有副作用算。
const READ_ONLY_TOOL_NAMES = Object.freeze(['read_file', 'search_memory', 'recall_event', 'hub_search', 'hub_get',
  'lookup_verified_memory', 'web_search', 'web_fetch', 'lookup_tool_result', 'list_artifacts', 'search_code']);
const DRAWING_READ_ONLY_ACTIONS = Object.freeze(['inspect', 'drafts', 'references', 'inspect_reference']);

// openrouter-client.js 里 toolCallMetadata / canonicalJson 的同一算法（没有导出，照抄；指纹只在本轮内部比对）
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
function toolCallMetadata(call) {
  const name = String(call?.function?.name || 'unknown');
  const rawArguments = String(call?.function?.arguments || '{}');
  let canonicalArguments = rawArguments;
  try { canonicalArguments = canonicalJson(JSON.parse(rawArguments)); } catch (_) { /* 不合法的 JSON 原样算指纹 */ }
  const argumentsHash = createHash('sha256').update(canonicalArguments).digest('hex').slice(0, 16);
  return { name, argumentsHash, fingerprint: `${name}:${argumentsHash}` };
}

/**
 * 给交回 ask() 的候选挂上「agy 这一轮已经做过的副作用」的结果缓存（键同 _runToolLoop 的 sideEffectResults：名字:参数散列）。
 * 挂成不可枚举的属性：候选在 ask() 里会被展开、拼进记账，这一格不跟着走、不进历史。没有副作用就不挂。
 */
function withAgySideEffects(candidate, sideEffectResults) {
  if (!candidate || typeof candidate !== 'object' || !(sideEffectResults instanceof Map) || !sideEffectResults.size) return candidate;
  Object.defineProperty(candidate, 'agySideEffectResults', { value: new Map(sideEffectResults), enumerable: false, configurable: true });
  return candidate;
}

function toolError(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

/** 开一本新账（原 _openToolTurn 里造账的那部分）。allowed = 这一轮放行的工具（名字 → 工具对象）。 */
function createToolTurn(input, turnNo, allowed) {
  const lane = laneOf(input);
  const turn = {
    no: turnNo,
    lane,
    allowed,
    // = ask() 里交给 _runToolLoop 的 requestLoopContext（{...loopContext, contextComponents}；心跳能力的 Symbol 键会跟着展开）
    ctx: { ...(input.loopContext || input.context || {}), contextComponents: input.contextComponents || null },
    closed: false,
    inflight: new Set(),
    chain: Promise.resolve(),
    seq: 0,
    callCount: 0,
    calls: [],
    toolEffects: [],
    toolCallsExecuted: 0,
    webEvidence: false,
    readOnlyResults: new Map(),
    sideEffectResults: new Map(),
    epoch: 0,
    drawingSlots: new Map(),
    late: 0,
    // _runToolLoop 的 isDuplicateCall 是「同一条回复」里查重；agy 没有这个边界，按整轮算
    duplicateFingerprints: new Set(),
    duplicateKeys: new Set(),
    // 已经开始执行、还没落地的调用（收尾等超时时按「结果不明」补进 calls）
    running: new Map(),
  };
  return turn;
}

/** 工具结果里「照实告诉谁」的说法按车道换（心跳那一拍是记进账里，不是告诉用户）。 */
function laneTellPhrase(lane) {
  return lane === 'heartbeat' ? '照实记进这一拍的账里' : lane === 'group' ? '在这一批的群回复里照实说' : `照实告诉 ${runtimeName('ownerDisplay')}`;
}

/**
 * 本轮 prompt 收尾（或出错）后：关门（排队还没开始的调用一律拒、不执行），等已经在执行的落地，最多 waitMs。
 * 到点还没落地的，按「结果不明」补进 calls（续写时 API 看到的工具往来和事实一致），它晚到的结果不再进 calls；
 * 它的副作用记账对象在执行前就进了 toolEffects（outcome=unknown），_toolRunSummary 交出去的是深拷贝，晚到的改动不影响历史。
 */
async function settleToolTurn(turn, waitMs, log) {
  if (!turn.inflight.size) return;
  let timer;
  const settled = waitMs > 0 && await Promise.race([
    Promise.allSettled([...turn.inflight]).then(() => true),
    new Promise((resolve) => { timer = setTimeout(() => resolve(false), waitMs); timer.unref?.(); }),
  ]);
  clearTimeout(timer);
  if (!settled) {
    turn.late = turn.running.size;
    for (const entry of turn.running.values()) {
      if (entry.reported) continue;
      entry.reported = true;
      turn.calls.push({
        id: entry.id, name: entry.name, arguments: entry.arguments, reviewMessage: null, sideEffectful: entry.sideEffectful,
        contentForModel: JSON.stringify({ error: `桥收尾时这个工具还没执行完，结果不明：它可能已经做了，也可能没做。不要再调用一次，${laneTellPhrase(turn.lane)}结果不确定。`, outcome: 'unknown' }),
      });
    }
    log(`本轮收尾时还有 ${turn.running.size} 个工具没落地（按「结果不明」记账和交代，不等了）`);
  }
}

/** tools/call 进来的一次调用：这一轮门开着、放行、没到上限才排队交给 runOne（一次只执行一个）。 */
function handleToolCall(turn, name, args, { stopped, lastLane, isExcluded, maxCallsPerTurn, runOne }) {
  if (stopped || !turn || turn.closed) {
    const what = (turn && turn.lane) || lastLane;
    return toolError(`现在没有正在进行的${what === 'heartbeat' ? '心跳那一拍' : what === 'dm' ? ` ${runtimeName('ownerDisplay')} 私聊回合` : what === 'group' ? '群聊那一批' : '回合（私聊、群聊或心跳）'}，桥不执行任何工具。这次调用没有执行。`);
  }
  if (turn.lane === 'heartbeat' && !turn.allowed.has(name) && HEARTBEAT_TOOL_ALIASES[name] && turn.allowed.has(HEARTBEAT_TOOL_ALIASES[name])) {
    return toolError(`${name} 是私聊用的那一版，心跳这一拍不能用，桥没有执行。心跳这一拍要用 ${HEARTBEAT_TOOL_ALIASES[name]}（参数照它的说明填）。`);
  }
  if (isExcluded(name) || !turn.allowed.has(name)) {
    return toolError(`这一轮不能用 ${name}，桥没有执行。需要它就${turn.lane === 'heartbeat' ? '照实记进这一拍的账里：这一拍做不了'
      : turn.lane === 'group' ? '在这一批的群回复里照实说这一批做不了' : `照实告诉 ${runtimeName('ownerDisplay')} 这一轮做不了`}。`);
  }
  if (turn.callCount >= maxCallsPerTurn) {
    return toolError(`这一轮的工具调用已经到上限（${maxCallsPerTurn} 次），这次没有执行。用手上已有的结果回答。`);
  }
  turn.callCount += 1;
  // 一次只执行一个（_runToolLoop 也是逐个执行的）；排队期间轮次关了的不再执行
  const run = turn.chain.then(() => runOne(turn, name, args));
  turn.chain = run.then(() => {}, () => {});
  turn.inflight.add(run);
  run.then(() => turn.inflight.delete(run), () => turn.inflight.delete(run));
  return run;
}

/**
 * 执行一次工具调用。沿用 API 工具循环的调用指纹与结果缓存，按整轮查重，避免同一轮重复执行。
 * 绝不抛：出任何意外都变成一个 isError 的工具结果。
 */
async function runOneTool(turn, name, args, deps) {
  let runningEntry = null;
  try {
    if (turn.closed) return toolError('这一轮已经收尾，这次调用没有执行。');
    // 私聊轮是空操作；与 _runToolLoop 每次调用前一样。心跳轮拿到这一拍的心跳能力（回执要记进心跳账本）
    const autonomous = heartbeatBoundary(turn.ctx);
    const tool = turn.allowed.get(name);
    // 心跳轮的别名（heartbeat_write_diary 等）执行、记账、查重一律按工具的真名
    const listedName = name;
    if (turn.lane === 'heartbeat' && HEARTBEAT_ALIAS_REAL[name]) name = HEARTBEAT_ALIAS_REAL[name];
    const call = {
      id: `agy_${turn.no}_${++turn.seq}`,
      type: 'function',
      function: { name, arguments: JSON.stringify(args || {}) },
    };
    const meta = toolCallMetadata(call);
    // 照 _runToolLoop 的 isDuplicateCall——同一个调用（名字和参数都一样）、同一目标的 send_to_chat
    // （target + intentId）、记心跳经历，只执行第一份，后面的回同一句「重复，没执行」。agy 没有「同一条回复」，按整轮算。
    // 和 API 那边的一处不同：带 intentRef 的 send_to_chat（选稿、确认被扣下的私聊或附件）把 intentRef 也算进键里，
    // 否则「被扣下 → 拿 confirmRef 原样再发一次」在整轮查重下永远发不出去（API 那边这一步本来就在下一条回复里）。
    if (isDuplicateToolCall(turn, name, args, meta)) {
      deps.log(`[tool-loop] agy-turn=${turn.no} tool=${name} args_sha256=${meta.argumentsHash} action=duplicate_ignored`);
      const ignored = JSON.stringify({ ignored: true,
        instruction: '同一条回复里这个工具对同一目标已经调用过一次，这份重复调用没有执行；以第一份为准，不要再重复发，继续回答当前消息。' });
      turn.calls.push({ id: call.id, name, arguments: call.function.arguments, contentForModel: ignored, reviewMessage: null, sideEffectful: false });
      return mcpToolResult(ignored, null, false, deps.toolsConfig);
    }
    const stagedExperience = name === 'record_heartbeat_experience' && tool?.sideEffectPhase === 'history_commit';
    const drawingAction = name === 'draw_image' && args && typeof args === 'object' ? args.action : null;
    const drawingReadOnly = DRAWING_READ_ONLY_ACTIONS.includes(drawingAction);
    const sideEffectful = turn.allowed.has(listedName) && !stagedExperience && !drawingReadOnly && !READ_ONLY_TOOL_NAMES.includes(name);
    const cache = sideEffectful ? turn.sideEffectResults : turn.readOnlyResults;
    const cacheKey = sideEffectful ? meta.fingerprint : `${turn.epoch}:${meta.fingerprint}`;
    let toolResult = drawingReadOnly ? undefined : cache.get(cacheKey);
    let reviewMessage = null;
    let action = 'cached';
    if (toolResult === undefined) {
      let effect = null;
      let receiptId = null;
      const ledger = deps.host?.toolResultLedger || null;
      const ctx = name === 'draw_image'
        ? { ...turn.ctx, drawingSlot: String(turn.drawingSlots.get(meta.fingerprint) ?? turn.drawingSlots.set(meta.fingerprint, turn.drawingSlots.size).get(meta.fingerprint)) }
        : turn.ctx;
      runningEntry = { id: call.id, name, arguments: call.function.arguments, sideEffectful, reported: false };
      turn.running.set(call.id, runningEntry);
      // 心跳轮：照 _runToolLoop 心跳那段（openrouter-client.js「autonomous && this.toolResultLedger」）逐行对齐——
      // 执行前 begin + 心跳回执 started；执行后 complete + 回执 completed + sourceIds.add + 把 sourceId 塞进工具结果
      if (autonomous && ledger && name !== 'lookup_tool_result') {
        receiptId = ledger.begin(call, turn.ctx || {}, turn.seq);
        try { autonomous.recordToolReceipt?.(receiptId, name, 'started', ledger.filePath); } catch (error) { deps.log(`心跳回执 started 没记上：${diagnosticError(error)}`); }
      }
      const toolsByName = listedName === name ? turn.allowed : new Map([[name, tool]]);
      toolResult = await deps.host._executeToolCall(call, toolsByName, ctx, () => {
        if (!receiptId && ledger && name !== 'lookup_tool_result' && isOwnerAgentToolTurn(turn.ctx, deps.host?.ownerIds || new Set())) {
          receiptId = ledger.begin(call, turn.ctx || {}, turn.seq);
        }
        if (!sideEffectful) return;
        effect = { name, fingerprint: meta.fingerprint, outcome: 'unknown' };
        turn.toolEffects.push(effect);
      });
      if (name === 'draw_image') {
        try {
          const visual = require('../../../tools/drawing/drawing-vision.cjs').extract(toolResult);
          toolResult = visual.result;
          reviewMessage = visual.message;
        } catch (error) {
          // _runToolLoop 在这里会让整轮失败；这条线上改成一个工具错误，副作用（若有）仍按「结果不明」记账
          toolResult = { error: `画图审图的图片没通过校验：${diagnosticError(error)}` };
        }
      }
      if (receiptId) {
        try { ledger.complete(receiptId, toolResult); } catch (error) { deps.log(`工具账本补完成记录失败（不重做工具）：${diagnosticError(error)}`); }
        if (autonomous) {
          try {
            autonomous.recordToolReceipt?.(receiptId, name, 'completed', ledger.filePath, toolResult);
            autonomous.sourceIds?.add(receiptId);
          } catch (error) { deps.log(`心跳回执 completed 没记上：${diagnosticError(error)}`); }
          toolResult = { ...(toolResult && typeof toolResult === 'object' ? toolResult : { result: toolResult }), sourceId: receiptId };
        }
      }
      if (effect) effect.outcome = toolEffectOutcome(name, toolResult);
      if ((name === 'web_search' || name === 'web_fetch') && require('../../../tools/heartbeat-tool-evidence').toolEvidence(name, toolResult)?.completed) {
        turn.webEvidence = true;
      }
      if (!drawingReadOnly) cache.set(cacheKey, toolResult);
      turn.toolCallsExecuted += 1;
      action = 'executed';
      if (effect) turn.epoch += 1;
    }
    const encoded = (() => { try { return JSON.stringify(toolResult); } catch (_) { return '[unserializable]'; } })();
    deps.log(`[tool-loop] agy-turn=${turn.no} tool=${name} args_sha256=${meta.argumentsHash} action=${action} `
      + `outcome=${toolResult && typeof toolResult === 'object' && toolResult.error ? 'error' : 'ok'} result_bytes=${Buffer.byteLength(encoded || '')}`
      + `${sideEffectful ? ' side_effect=1' : ''}${turn.closed ? ' late=1' : ''}`);
    const resultForModel = action === 'cached'
      ? {
        ...(toolResult && typeof toolResult === 'object' ? toolResult : { result: toolResult }),
        _bridge: { repeatedCall: true, instruction: '相同工具调用已在本事务执行过；这是缓存结果。请据此回答，不要再次调用。' },
      }
      : toolResult;
    const contentForModel = JSON.stringify(resultForModel === undefined ? null : resultForModel);
    // 收尾等超时时已经按「结果不明」交代过的，晚到的结果不再进 calls
    if (!runningEntry || !runningEntry.reported) {
      turn.calls.push({ id: call.id, name, arguments: call.function.arguments, contentForModel, reviewMessage, sideEffectful });
    }
    return mcpToolResult(contentForModel, reviewMessage, Boolean(toolResult && typeof toolResult === 'object' && toolResult.error), deps.toolsConfig);
  } catch (error) {
    if (error?.code === 'HEARTBEAT_YIELD') return toolError('这一拍正在让位，工具没有执行。');
    deps.log(`工具 ${name} 处理出错（已转成工具错误）：${diagnosticError(error)}`);
    return toolError(`桥处理这个工具时出错了：${String(error?.message || error).slice(0, 300)}。执行结果不明，不要再调一次。`);
  } finally {
    if (runningEntry) turn.running.delete(runningEntry.id);
  }
}

/** 与 openrouter-client.js _runToolLoop 里 isDuplicateCall 同一判法，范围是整个 agy 回合。 */
function isDuplicateToolCall(turn, name, args, meta) {
  if (turn.duplicateFingerprints.has(meta.fingerprint)) return true;
  turn.duplicateFingerprints.add(meta.fingerprint);
  let key = null;
  if (name === 'record_heartbeat_experience') key = name;
  else if (name === 'send_to_chat') {
    const a = args && typeof args === 'object' ? args : {};
    key = `${name}:${String(a.target ?? '')}:${String(a.intentId ?? '')}${a.intentRef ? `:ref:${String(a.intentRef)}` : ''}`;
  }
  if (!key) return false;
  if (turn.duplicateKeys.has(key)) return true;
  turn.duplicateKeys.add(key);
  return false;
}

/** 引擎工具结果 → MCP tools/call 的 result。太长按 maxResultChars 截断并明说；画图审图的图片按 MCP image 块附上。 */
function mcpToolResult(text, reviewMessage, isError, toolsConfig) {
  const max = toolsConfig.maxResultChars;
  let body = String(text);
  if (body.length > max) {
    body = `${body.slice(0, max)}\n〔桥：这个工具的结果太长，原文 ${body.length} 字，这里只给了前 ${max} 字，后面截掉了。`
      + '需要后面的内容就缩小范围再查（换更准的关键词、指定分页或行号）。〕';
  }
  const content = [{ type: 'text', text: body }];
  if (reviewMessage && Array.isArray(reviewMessage.content)) {
    for (const part of reviewMessage.content) {
      if (part?.type === 'text') content.push({ type: 'text', text: String(part.text || '') });
      if (part?.type === 'image_url') {
        const match = /^data:([^;]+);base64,(.*)$/s.exec(String(part.image_url?.url || ''));
        if (match && match[2].length <= toolsConfig.maxImageBase64Chars) {
          content.push({ type: 'image', data: match[2], mimeType: match[1] });
        } else {
          content.push({ type: 'text', text: `〔桥：这张图太大，没随结果给你；画面要靠 ${runtimeName('ownerDisplay')} 那边看。〕` });
        }
      }
    }
  }
  return { content, isError: Boolean(isError) };
}

function toolRunSummary(turn) {
  return {
    calls: turn ? turn.calls.slice() : [],
    toolCallsExecuted: turn ? turn.toolCallsExecuted : 0,
    toolEffects: turn ? turn.toolEffects.map((effect) => ({ ...effect })) : [], // 深拷贝：晚到的工具改 outcome 不影响已交出去的
    webEvidence: Boolean(turn && turn.webEvidence),
  };
}

/** 与主工具循环一样，已经执行过有副作用的工具时，把这项事实附到错误上。 */
function attachToolEffects(error, turn) {
  if (!turn || !turn.toolEffects.length || !error || typeof error !== 'object' || Object.isFrozen(error)) return error;
  error.toolEffects = [...(Array.isArray(error.toolEffects) ? error.toolEffects : []), ...turn.toolEffects.map((effect) => ({ ...effect }))];
  error.toolSideEffects = true;
  error.manualRetryOnly = true;
  return error;
}

module.exports = {
  READ_ONLY_TOOL_NAMES,
  DRAWING_READ_ONLY_ACTIONS,
  canonicalJson,
  toolCallMetadata,
  toolError,
  withAgySideEffects,
  createToolTurn,
  laneTellPhrase,
  settleToolTurn,
  handleToolCall,
  runOneTool,
  isDuplicateToolCall,
  mcpToolResult,
  toolRunSummary,
  attachToolEffects,
};

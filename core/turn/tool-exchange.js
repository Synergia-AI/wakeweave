// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { heartbeatBoundary } = require('./heartbeat-context');
const { READ_ONLY_TOOL_NAMES, DRAWING_READ_ONLY_ACTIONS, toolEffectOutcome } = require('../contracts/tool-effects-contract.js');
const { toolCallMetadata, toolResultMetadata } = require('./tool-loop-evidence.js');

// Preserve the reply cap before appending its tool-call message to the transcript.
const MAX_TOOL_CALLS_PER_REPLY = 16;

// Cache results and retain uncertain writes across the iterations of one turn.
// Neither provider routing nor candidate publication has access to execute here.
function createToolExchange(toolsByName, requestContext, sameTurn, causalHash, toolPort) {
  let toolCallsExecuted = 0, webEvidence = false;
  const toolEffects = [];
  let toolStateEpoch = 0;
  const readOnlyResults = new Map();
  const sideEffectResults = sameTurn?.sideEffectResults ?? new Map();
  const drawingSlots = sameTurn ? (sameTurn.drawingSlots ??= new Map()) : new Map();

  async function apply(message, messages, autonomous, iteration, finishReason) {
    // 3 拍心跳出现过每轮调用数 1、2、4…512 地翻倍——同一个调用一份份重复，工具其实只执行了一次，
    // 可每一份都连同缓存结果带进下一轮请求，收口那轮一拍 40 万 token、整拍约 80 万。
    // 同一条回复里一模一样的调用（名字和参数都相同）只执行、只回结果一份，其余只回一句「重复，没执行」；
    // 一条回复最多收 MAX_TOOL_CALLS_PER_REPLY 个调用，多出来的整条拿掉。
    if (message.tool_calls.length > MAX_TOOL_CALLS_PER_REPLY) {
      toolPort.log(`[tool-loop] causal=${causalHash} iteration=${iteration + 1} calls=${message.tool_calls.length} `
        + `kept=${MAX_TOOL_CALLS_PER_REPLY} action=cap-calls-per-reply`);
      message = { ...message, tool_calls: message.tool_calls.slice(0, MAX_TOOL_CALLS_PER_REPLY) };
    }
    const sameReplyFingerprints = new Set();
    messages.push({ ...message, role: 'assistant', content: message.content || null, tool_calls: message.tool_calls });
    let freshCalls = 0;
    // 同一条模型回复里对同一目标发两份不同的 send_to_chat、或记两份心跳经历（实测：
    // 同一毫秒内各两份），后一份只会和前一份冲突、拖垮整轮。只执行第一份，其余给个说明不执行。
    const duplicateKeys = new Set();
    const isDuplicateCall = (call) => {
      const fingerprint = toolCallMetadata(call).fingerprint;
      if (sameReplyFingerprints.has(fingerprint)) return true;
      sameReplyFingerprints.add(fingerprint);
      let key = null;
      try {
        const name = call?.function?.name;
        if (name === 'record_heartbeat_experience') key = name;
        else if (name === 'send_to_chat') {
          const args = JSON.parse(call.function.arguments || '{}');
          // 带不同 intentId 的是主人明确分开的意图，不算重复。
          key = `${name}:${String(args?.target ?? '')}:${String(args?.intentId ?? '')}`;
        }
      } catch (_) { /* 参数解析失败交给正常路径报错 */ }
      if (!key) return false;
      if (duplicateKeys.has(key)) return true;
      duplicateKeys.add(key);
      return false;
    };
    for (const call of message.tool_calls) {
      heartbeatBoundary(requestContext);
      const meta = toolCallMetadata(call);
      if (isDuplicateCall(call)) {
        toolPort.log(`[tool-loop] causal=${causalHash} iteration=${iteration + 1} tool=${meta.name} args_sha256=${meta.argumentsHash} action=duplicate_ignored`);
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: JSON.stringify({ ignored: true,
            instruction: '同一条回复里这个工具对同一目标已经调用过一次，这份重复调用没有执行；以第一份为准，不要再重复发，继续回答当前消息。' }),
        });
        continue;
      }
      // Only implemented read-only tools can be automatically retried.
      // Preserve conservative treatment of other registered tools, including
      // extension tools whose mutation outcome is not declared read-only.
      const stagedExperience = meta.name === 'record_heartbeat_experience'
        && toolsByName.get(meta.name)?.sideEffectPhase === 'history_commit';
      let drawingAction = null;
      if (meta.name === 'draw_image') { try { drawingAction = JSON.parse(call.function.arguments || '{}').action; } catch (_) {} }
      const drawingReadOnly = DRAWING_READ_ONLY_ACTIONS.includes(drawingAction);
      const sideEffectful = toolsByName.has(meta.name) && !stagedExperience && !drawingReadOnly
        && !READ_ONLY_TOOL_NAMES.includes(meta.name);
      const cache = sideEffectful ? sideEffectResults : readOnlyResults;
      const cacheKey = sideEffectful ? meta.fingerprint : `${toolStateEpoch}:${meta.fingerprint}`;
      let toolResult = drawingReadOnly ? undefined : cache.get(cacheKey);
      let drawingReviewMessage = null;
      let action = 'cached';
      if (toolResult === undefined) {
        // Mark only at the actual execution boundary, after tool/JSON
        // validation. Once execute starts, an exception can still mean
        // a write happened but its acknowledgement was lost.
        let effect = null;
        let receiptId = null;
        if (autonomous && toolPort.ledger && meta.name !== 'lookup_tool_result') {
          // Heartbeat validation errors are engineering records too. Keep
          // them in the full ledger, but never in next-round projection.
          receiptId = toolPort.ledger.begin(call, requestContext || {}, iteration + 1);
          autonomous.recordToolReceipt?.(receiptId, meta.name, 'started', toolPort.ledger.filePath);
        }
        toolResult = await toolPort.execute(call, toolsByName, meta.name === 'draw_image' ? { ...requestContext, drawingSlot: String(drawingSlots.get(meta.fingerprint) ?? drawingSlots.set(meta.fingerprint,drawingSlots.size).get(meta.fingerprint)) } : requestContext, () => {
          if (!receiptId && toolPort.ledger && meta.name !== 'lookup_tool_result'
            && toolPort.isOwnerTurn(requestContext)) {
            receiptId = toolPort.ledger.begin(call, requestContext || {}, iteration + 1);
          }
          if (!sideEffectful) return;
          effect = { name: meta.name, fingerprint: meta.fingerprint, outcome: 'unknown' };
          toolEffects.push(effect);
        });
        if (meta.name === 'draw_image') {
          const visual = toolPort.drawing.extractVisual(toolResult); // Drawing 接口（core/contracts/drawing.js），入口注入
          toolResult = visual.result;
          drawingReviewMessage = visual.message;
        }
        if (receiptId) {
          // The result becomes recoverable before another provider call or final
          // answer. A failed append after a side effect must not cause replay.
          toolPort.ledger.complete(receiptId, toolResult);
          if (autonomous) {
            autonomous.recordToolReceipt?.(receiptId, meta.name, 'completed', toolPort.ledger.filePath, toolResult);
            autonomous.sourceIds?.add(receiptId);
            toolResult = { ...(toolResult && typeof toolResult === 'object' ? toolResult : { result: toolResult }), sourceId: receiptId };
          }
        }
        if (effect) effect.outcome = toolEffectOutcome(meta.name, toolResult);
        if ((meta.name === 'web_search' || meta.name === 'web_fetch') && toolPort.evidence(meta.name, toolResult)?.completed) webEvidence = true;
        if (!drawingReadOnly) cache.set(cacheKey, toolResult);
        toolCallsExecuted += 1;
        freshCalls += 1;
        action = 'executed';
        if (effect) toolStateEpoch += 1;
      }
      const resultMeta = toolResultMetadata(toolResult);
      toolPort.log(
        `[tool-loop] causal=${causalHash} iteration=${iteration + 1} final=0 `
        + `finish_reason=${finishReason || 'null'} tool=${meta.name} `
        + `args_sha256=${meta.argumentsHash} action=${action} `
        + `outcome=${resultMeta.outcome} result_bytes=${resultMeta.bytes}`,
      );
      const resultForModel = action === 'cached'
        ? {
            ...(toolResult && typeof toolResult === 'object' ? toolResult : { result: toolResult }),
            _bridge: {
              repeatedCall: true,
              instruction: '相同工具调用已在本事务执行过；这是缓存结果。请据此回答，不要再次调用。',
            },
          }
        : toolResult;
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: JSON.stringify(resultForModel),
      });
      if (drawingReviewMessage) messages.push(drawingReviewMessage);
    }
    return { message, freshCalls };
  }

  return {
    apply,
    get executedCount() { return toolCallsExecuted; },
    effects() {
      return {
        toolCallsExecuted, webEvidence,
        toolSideEffects: toolEffects.length > 0, toolEffects,
      };
    },
  };
}

module.exports = { createToolExchange };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { withProviderAttemptRecorder } = require('./heartbeat-usage-context');
const { heartbeatRuntime, heartbeatBoundary } = require('./heartbeat-context');
const { finishToolRound, textOnlyToolFinalizationMessages, textOnlyToolHistory } = require('./tool-loop-finalization.js');
const { recoverEmptyCompletion, isBlankCompletionMessage } = require('./tool-loop-empty-recovery.js');
const { toolLoopCausalHash } = require('./tool-loop-evidence.js');
const { noteProviderDecision } = require('./provider-turn-timeline.js');
const { createToolExchange } = require('./tool-exchange.js');
const { outputRouteFromProviderMeta, mergeOutputRoutes } = require('./turn-publication-meta.js');

// 5→12。周年写信任务实测：先翻回忆（hub_search×4）就耗光5轮预算，
// 还没轮到 write 就被强制收口（update 对应编号 operator-paused）。多工具长任务
// （查记忆+写多个文件）自然形状是 8-10 轮，12 留余量；正常任务 2-3 轮收口不受影响。
const MAX_TOOL_ITERATIONS = 12;
const MAX_AGENT_TOOL_ITERATIONS = 24;

const AUTONOMOUS_TAIL_MARK = '\n\n【实际请求时刻的自主状态】\n';
function withoutAutonomousTail(text) {
  const at = String(text).indexOf(AUTONOMOUS_TAIL_MARK);
  return at >= 0 ? String(text).slice(0, at) : String(text);
}
// 用户：心跳整条链跟私聊一样。私聊和心跳都按私聊链走，配电室给私聊停掉的站两边一起跳过。
function followsPrivateChain(context) {
  return context?.trustZone === 'dm' || context?.source === 'heartbeat';
}

// 私聊工具轮：模型没走 tool_calls、却把调用写进了正文。能解析出参数、桥认识的，转成真调用交给下面的循环执行；
// 同一事务里同一个目标已经这样执行过的，之后再写只剥不执行（他重写正文时常把调用再抄一遍）。
function promoteTextToolCalls(message, { toolsByName, doneKeys, label, outputGuard }) {
  const cleaned = outputGuard.extractTextToolCalls(message.content);
  if (!cleaned.changed) return { message, promoted: [], stripped: [] };
  const promoted = [];
  const stripped = [];
  for (const call of cleaned.calls) {
    const tool = toolsByName.get(call.name);
    if (!tool || !call.args) { stripped.push(call.name); continue; }
    const declared = tool.definition?.function?.parameters?.properties;
    const args = declared && typeof declared === 'object'
      ? Object.fromEntries(Object.entries(call.args).filter(([key]) => Object.hasOwn(declared, key)))
      : call.args;
    const key = call.name === 'send_to_chat' ? `${call.name}:${String(args.target ?? '')}` : call.name;
    if (doneKeys.has(key)) { stripped.push(call.name); continue; }
    doneKeys.add(key);
    promoted.push({ id: `textcall_${label}_${promoted.length + 1}`, type: 'function',
      function: { name: call.name, arguments: JSON.stringify(args) } });
  }
  const next = { ...message, content: cleaned.text };
  if (promoted.length) next.tool_calls = promoted;
  return { message: next, promoted, stripped, removed: cleaned.removed };
}


// Own provider/tool iterations. The caller owns conversation history and selects
// the tools that were already authorized for this turn.
// provider（core/contracts/turn-provider.js）发每一次请求，outputGuard（core/contracts/output-guard.js）检查正文；都由入口注入。
async function runToolLoop(messages, onContent, activeTools, requestContext, sameTurn, {
  transport, group, main, toolPort, isBlockedFinish, completionMarkerMinChars, provider, outputGuard,
}) {
  const toolDefs = activeTools.map((t) => t.definition);
  // Only an actual file/command call extends the loop. Merely offering those
  // tools to 用户 must not change the budget of diary/memory-only turns.
  let maxToolIterations = MAX_TOOL_ITERATIONS;
  const toolsByName = new Map(activeTools.map((tool) => [tool.definition.function.name, tool]));
  const causalHash = toolLoopCausalHash(requestContext);
  const exchange = createToolExchange(toolsByName, requestContext, sameTurn, causalHash, toolPort);
  const textCallDoneKeys = new Set();
  // 每一轮都在系统提示末尾接一段「实际请求时刻的自主状态」并写回同一个消息数组，
  // 返工、重抽再进这里时记下的「底稿」已经带着上一段，于是一段接一段叠上去。底稿先剥掉旧的那段。
  const autonomousSystemBase = heartbeatRuntime(requestContext) && typeof messages[0]?.content === 'string'
    ? withoutAutonomousTail(messages[0].content) : null;
  try {
    for (let iteration = 0; iteration < maxToolIterations; iteration++) {
      const callProvider = (callKind, operation, contextOverrides = {}) => withProviderAttemptRecorder(
        requestContext?.providerAttemptTimeline?.scope?.({
          ...requestContext,
          toolIteration: iteration + 1,
          ...contextOverrides,
        }, callKind),
        operation,
      );
      const requestFollowup = (callKind, request, scope) => callProvider(callKind,
        () => provider.requestFollowup({ ...request, callKind }), scope);
      const autonomous = heartbeatBoundary(requestContext);
      if (autonomous?.refreshTail && autonomousSystemBase !== null) {
        messages[0] = { ...messages[0], content: `${autonomousSystemBase}${AUTONOMOUS_TAIL_MARK}${JSON.stringify(autonomous.refreshTail())}` };
      }
      // 最后一轮不带 tools 强制收口——生产实测模型会连环调工具把循环耗尽
      //（"工具调用循环耗尽 5 次"报错），工具其实都执行成功了，只差一句最终回复。
      // 收口轮模型无工具可调，只能输出文字总结（比 tool_choice:'none' 对中转站兼容性更稳）
      const isFinalRound = iteration === maxToolIterations - 1;
      const effectiveTools = isFinalRound || toolDefs.length === 0 ? undefined : toolDefs;
      const responseRouting = {};
      if (autonomous) responseRouting.heartbeatReadSignal = autonomous.readSignal;
      if (Number(requestContext?.maxOutputTokens) > 0) responseRouting.maxOutputTokens = Number(requestContext.maxOutputTokens);
      if ((followsPrivateChain(requestContext) || autonomous) && main.disabledProviders?.size) {
        responseRouting.disabledProviderNames = main.disabledProviders;
      }
      if (requestContext?.safetyAlternateProvider) {
        // 重抽换站只借用这一轮。把成功的备选站记成当前站，会让后续几分钟的私聊越过配置的首选。
        responseRouting.borrowOnce = true;
        responseRouting.disabledProviderNames = main.providers
          .filter((provider) => provider.name !== requestContext.safetyAlternateProvider)
          .map((provider) => String(provider.name).trim().toLowerCase());
      }
      // 群聊模型分路（会诊共识：群聊换 Flash 保速度、私聊保 Pro 保深度）。
      // 整链冷却：群模型近期整链失败过，冷却期内群请求直走主链。
      const overrideCoolingDown = group.downUntil && Date.now() < group.downUntil;
      const isGroupContext = requestContext?.trustZone === 'family_group'
        || requestContext?.trustZone === 'external_group';
      const requestedModelOverride = overrideCoolingDown || requestContext?.safetyAlternateProvider
        ? null : (requestContext?.modelOverride || null);
      // 一次自然群请求已经把某个站/路由证实为超时或可重试故障后，下一批在既有
      // 5分钟冷却内从尚未失败的原链候选起步。没有新增探活或站序；冷却到期后
      // 正常流量会自动再试首选。Safety/内容拒绝不会进入这张线路故障表。
      const modelOverride = isGroupContext && requestedModelOverride
        ? group.select(requestedModelOverride, Date.now(), requestContext?.contractRepairAvoidRoute,
          (kind, detail) => noteProviderDecision(requestContext, kind, detail))
        : requestedModelOverride;
      if (isGroupContext && requestContext?.modelOverride && !modelOverride && iteration === 0) {
        noteProviderDecision(requestContext, 'group-chain-down', {
          route: requestContext.modelOverride,
          until: group.downUntil || null,
        });
      }
      // 这批群消息要走主链（整链冷却中，或链上每一环都在冷却）时排一次后台试探。
      if (isGroupContext && requestContext?.modelOverride && !modelOverride) {
        group.scheduleRecovery();
      }
      // 群链失败/冷却后走主链仍是群请求，不能恢复私聊的分钟级等待和重试。
      // 主链超时继续既有下一站；跨站单发仍由上层群链选择下一候选。
      if (isGroupContext && !onContent) Object.assign(responseRouting, {
        requestTimeoutMs: group.timeoutMs(),
        failFastOnTimeout: true,
        advanceProviderOnTimeout: true,
        timeoutKind: 'group_slow_fallback',
      });
      // 私聊首选渠道迟迟不回时并发请求后继渠道，避免长链的第一节把整轮拖住。
      // 原来要等满 240 秒（遇到 503 还在同一节再等一遍）才轮到下一节，最坏 8 分钟；他私聊群聊共用一条队，这几分钟哪儿都不出声。
      // 现在私聊等到 privateHedgeAfterMs 第一节还没回，就把同一句同时交给链上的下一节，谁先回用谁，另一个当场掐掉（_callApiHedged）。
      if (requestContext?.trustZone === 'dm' && !autonomous && !onContent && !modelOverride
          && !requestContext?.safetyAlternateProvider && Number(main.hedgeAfterMs) > 0) {
        responseRouting.hedgeAfterMs = Number(main.hedgeAfterMs);
      }
      const slowGroupPrimary = Boolean(
        !onContent
        && isGroupContext
        && modelOverride
        && modelOverride === group.primary,
      );
      // 不带 tools 的请求（重抽/续写/合同纠正）从第 0 轮起就把工具往来转成资料。
      const requestMessages = isFinalRound
        ? textOnlyToolFinalizationMessages(messages)
        : toolDefs.length === 0 ? textOnlyToolHistory(messages) : messages;
      let res = await provider.requestTurn({
        requestMessages, effectiveTools, onContent, modelOverride, responseRouting,
        isGroupContext, requestedModelOverride, slowGroupPrimary,
      }, callProvider);
      transport.logUsage(res.usage, {
        ...(res._providerMeta || {}),
        heartbeatRuntime: heartbeatRuntime(requestContext),
        purpose: requestContext?.usagePurpose || 'chat',
        trustZone: requestContext?.trustZone || 'unknown',
        toolIteration: iteration + 1,
        controlTokensEstimate: requestContext?.controlTokensEstimate || 0,
        payloadTokensEstimate: requestContext?.payloadTokensEstimate || 0,
        contractRepairAttempt: requestContext?.contractRepairAttempt || null,
        safetyRerollAttempt: requestContext?.safetyRerollAttempt || null,
        continuationAttempt: requestContext?.continuationAttempt || null,
        candidatePhase: requestContext?.candidatePhase || null,
        contextComponents: iteration === 0 ? requestContext?.contextComponents || null : null,
      });
      let textOnlyEmptyRecovery = false;
      let message = res.choices?.[0]?.message;
      if (!message) throw new Error('响应缺少 choices[0].message 字段');

      if (isBlankCompletionMessage(message)) {
        textOnlyEmptyRecovery = exchange.executedCount > 0;
        ({ res, message } = await recoverEmptyCompletion({
          res, requestMessages: textOnlyEmptyRecovery ? textOnlyToolFinalizationMessages(messages) : requestMessages,
          effectiveTools: textOnlyEmptyRecovery ? undefined : effectiveTools, modelOverride, responseRouting,
          textOnlyEmptyRecovery, requestContext, iteration, main, isBlockedFinish,
        }, requestFollowup, transport));
      }

      // （见 text-tool-calls.js）：私聊里模型把调用写进正文，桥原来当普通字发给主人，工具一次没执行。
      if (requestContext?.trustZone === 'dm' && !autonomous && !isFinalRound && !textOnlyEmptyRecovery
          && toolDefs.length && !(Array.isArray(message.tool_calls) && message.tool_calls.length)
          && typeof message.content === 'string' && message.content.trim()) {
        const promotion = promoteTextToolCalls(message, {
          toolsByName, doneKeys: textCallDoneKeys, label: `${causalHash}_${iteration + 1}`, outputGuard,
        });
        if (promotion.message !== message) {
          transport.log(
            `[text-tool-call] causal=${causalHash} iteration=${iteration + 1} `
            + `promoted=${promotion.promoted.map(call => call.function.name).join(',') || '-'} `
            + `stripped=${promotion.stripped.join(',') || '-'} ledger=${promotion.removed?.ledger || 0} tail=${promotion.removed?.tail || 0} `
            + `chars=${message.content.length}->${promotion.message.content.length}`,
          );
          message = promotion.message;
        }
      }

      if (Array.isArray(message.tool_calls) && message.tool_calls.length) {
        if (textOnlyEmptyRecovery) {
          const error = new Error('仅正文恢复仍返回工具调用，未执行这些调用，本轮正文未完成');
          error.code = 'MODEL_EMPTY_RESPONSE';
          throw error;
        }
        if (toolDefs.length === 0) throw new Error('no-tools 请求收到模型工具调用，已 fail-closed');
        const finishReason = res.choices?.[0]?.finish_reason ?? null;
        if (!isFinalRound && message.tool_calls.some((call) =>
          ['run_command', 'write_file'].includes(call?.function?.name))) {
          maxToolIterations = MAX_AGENT_TOOL_ITERATIONS;
        }
        // 最后一轮虽然没有再发送 tools definition，上游仍可能沿着历史里的
        // tool_calls 继续返回工具指令。旧代码检查的是初始 toolDefs.length，因而
        // 会把这轮工具也真实执行，然后 for 循环直接耗尽。最后一轮有正文就收下；
        // 没正文则绝不再执行副作用，转入一次独立的 no-tools finalization。
        if (isFinalRound) {
          return await finishToolRound({
            message, res, messages, requestContext, causalHash, iteration, finishReason,
            modelOverride, responseRouting,
            effects: exchange.effects(),
          }, requestFollowup, transport);
        }
        const applied = await exchange.apply(message, messages, autonomous, iteration, finishReason);
        message = applied.message;
        const freshCalls = applied.freshCalls;
        // 私聊模型可能同时交付完整正文并调用记感受工具，需要保住已经生成的正文。
        // 原来记完还要带着十万 token 再问一轮，重写一遍正文才发，多等约 50 秒（39 轮里 12 轮）。这一条回复只调了记感受、
        // 记成功了、正文也是一篇完整的回复（够长或已经带 ♡），就直接发这版。记感受报错照旧再问一轮，让他改了再记。
        if (requestContext?.trustZone === 'dm'
            && message.tool_calls.every(call => call?.function?.name === 'record_heartbeat_experience')
            && message.tool_calls.every(call => {
              const result = messages.find(item => item.role === 'tool' && item.tool_call_id === call.id);
              try { const parsed = JSON.parse(result?.content || 'null'); return Boolean(parsed) && !parsed.error; } catch (_) { return false; }
            })) {
          const body = String(message.content || '').trim();
          if (body.length >= completionMarkerMinChars || (body && outputGuard.hasCompletionMarker(body))) {
            transport.log(`[tool-loop] causal=${causalHash} iteration=${iteration + 1} action=dm-body-with-experience-send chars=${body.length}`);
            return {
              text: body,
              finishReason: 'stop',
              ...exchange.effects(),
              outputRoutes: mergeOutputRoutes(outputRouteFromProviderMeta(res._providerMeta)),
            };
          }
        }
        // 这一轮要的全是本事务已经执行过的调用：它在打转，下一轮就收口（不带工具，只出正文）。
        if (!freshCalls && !isFinalRound && iteration + 2 < maxToolIterations) {
          transport.log(`[tool-loop] causal=${causalHash} iteration=${iteration + 1} action=all-repeated-finalize-next`);
          maxToolIterations = iteration + 2;
        }
        continue;
      }

      if (message.content && message.content.trim()) {
        // 生产事故：finish_reason==='length' 意味着回复是被 max_tokens 截断的，
        // 不是自然说完——加高上限后应该很少见，留个日志方便以后复现同类问题时一眼看出根因
        const finishReason = res.choices?.[0]?.finish_reason;
        if (finishReason === 'length') {
          transport.log('[candidate] finish_reason=length，进入事务内有界续写，不提交当前半截候选');
        }
        return {
          text: message.content.trim(),
          finishReason: finishReason || null,
          ...exchange.effects(),
          outputRoutes: mergeOutputRoutes(outputRouteFromProviderMeta(res._providerMeta)),
        };
      }

      // 循环这一轮既没有 tool_calls 也没有文字内容——当成错误处理，不能悄悄放过
      const finishReason = res.choices?.[0]?.finish_reason ?? null;
      if (isGroupContext && isBlockedFinish(finishReason)) {
        transport.log('[candidate] 安全拒绝，空回换路耗尽 body_logged=0');
        throw Object.assign(new Error('安全拒绝，空回换路耗尽'), {
          code: 'SAFETY_TEMPLATE_EXHAUSTED', manualRetryOnly: true,
        });
      }
      const error = new Error(
        `模型这一轮既未返回文字也未请求工具调用（iteration=${iteration}, finish_reason=${finishReason || 'null'}）`,
      );
      error.code = 'MODEL_EMPTY_RESPONSE';
      throw error;
    }
    throw new Error(`工具调用循环耗尽 ${maxToolIterations} 次仍未得到最终回答`);
  } catch (error) {
    const effects = exchange.effects();
    if (effects.toolSideEffects) {
      error.toolEffects = effects.toolEffects;
      error.toolSideEffects = true;
      error.manualRetryOnly = true;
    }
    throw error;
  }
}

module.exports = { runToolLoop, followsPrivateChain };

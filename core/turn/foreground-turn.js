// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { groupGenerationFailure } = require('../contracts/group-generation-failure.cjs');
const { groupDraft } = require('./group-draft.js');
const { diagnosticError } = require('../contracts/diagnostic-error.cjs');

const { requirePersonaSection } = require('../contracts/persona-pack.js');
const { createHash } = require('node:crypto');
const { createChunkEmitter } = require('./chunk-emitter.js');
const { isValidResponseContract } = require('./response-contracts.js');
const { withoutBlockedText } = require('./provider-turn-timeline.js');
const { mergeOutputRoutes, foregroundPublicationMeta, reportResultMeta } = require('./turn-publication-meta.js');
const { prepareForegroundContext } = require('./foreground-turn-context.js');
const { commitForegroundTurn } = require('./foreground-turn-commit.js');

// 群里没调用工具却说查过/搜过/要去查（见 ask() 里 group-lookup-claim）。
const GROUP_LOOKUP_CLAIM = /搜|查了|查过|查到|查一下|查证|去查|去翻|翻了一圈|顺着网线|官宣/u;
// 退回闸只看要发进群的 replies[].text；look 是他自己的核对草稿，「没查到」写在那里不算说查过。
function groupReplyBodies(draft) {
  const parsed = groupDraft(draft);
  return parsed ? parsed.replies.map((reply) => String(reply?.text || '')).join('\n') : String(draft || '');
}
// 模型可能没查证就纠正群友。看到它在公开回复里断言对方有误时，需要证据或重写。
const GROUP_DISPUTE_CLAIM = /还没(?:播|出|上|开播|上映|发布|官宣)|没(?:开播|上映|发布)|根本(?:没|不是|不存在)|不存在|没这回事|假的|假条目|P的|P出来|编的|虚空|平行宇宙|记串|谣言|钓鱼|饭制|预制梗|连个(?:预告|影)|穿越|骗|山寨|套壳|假型号|未来款/u;

// Coordinate one ordinary/AGY/engine-capability turn, including causal replay
// and retry decisions. Dependencies expose specific owners, not the client.
async function runForegroundTurn({ parts, onChunk, onResultMeta, context, autonomous }, ports) {
  const { history, observations, activity, circuit, routing, logger } = ports;
  const communication = autonomous ? null : observations.foreground(context);
  if (circuit.isTripped()) {
    const error = new Error('断路器跳闸中，桥暂停回应，等待人工清除 .circuit-state');
    error.circuitOpen = true;
    throw error;
  }

  const userContent = observations.formatParts(parts);
  const modelUserText = parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n') || '[图片消息]';
  // 群聊的瞬时协议头只服务本次模型调用。historyUserText 是同一批消息的可读、
  // 动态事实视图：用于历史、Hub 召回、因果散列和 raw transcript，避免控制文本
  // 进入任何会被下一轮再次读取的持久层。
  const userTextForHistory = context.historyUserText ?? modelUserText;
  const sourcePartsForHistory = context.historyUserText === null
    ? parts
    : [
        { type: 'text', text: userTextForHistory },
        ...parts.filter((part) => part.type === 'image'),
      ];
  const circuitFailureKey = context.causalIds.length
    ? `causal:${context.causalIds.join(',')}`
    : `${context.source}:${context.chatId || '-'}:${createHash('sha256').update(userTextForHistory).digest('hex').slice(0, 16)}`;
  const coverage = history.causalCoverage(context.causalIds);
  if (coverage.overlap) {
    const error = new Error(`causalIds 与已持久化轮次部分重叠，拒绝把旧消息和新消息再次入模：${context.causalIds.join(',')}`);
    error.code = 'CAUSAL_OVERLAP';
    throw error;
  }
  const cachedTurn = coverage.turn;
  const cachedContractInvalid = Boolean(
    cachedTurn
    && context.responseContract
    && !isValidResponseContract(context.responseContract, cachedTurn.assistant, context),
  );
  if (cachedTurn && !cachedContractInvalid) {
    await history.restoreUncommittedTurn(cachedTurn);
    logger.line(`[history] causal replay 命中，跳过重复模型调用 ids=${context.causalIds.join(',')}`);
    if (onChunk) {
      const chunks = Array.isArray(cachedTurn.chunks) && cachedTurn.chunks.length
        ? cachedTurn.chunks
        : [{ kind: 'content', text: cachedTurn.assistant }];
      for (const chunk of chunks) onChunk(chunk);
    }
    reportResultMeta(onResultMeta, {
      outputRoutes: mergeOutputRoutes(cachedTurn.outputRoutes || []),
      replayed: true,
      ...foregroundPublicationMeta(communication, cachedTurn.publication, 'replay'),
    }, logger.sink);
    return String(cachedTurn.assistant || '');
  }
  if (cachedContractInvalid) {
    logger.line(`[history] causal replay 命中协议失约输出，原文保留并重新生成纠正版 ids=${context.causalIds.join(',')}`);
  }
  // 状态卡 spool（纯本地 append，微秒级，零模型调用——判定在独立 status-worker）。
  // 只认 owner 的消息：群批取 semanticMessages 里 senderId∈ownerIds 的逐条原文，
  // 私聊取本轮文本。terminal/trusted_local 是我们的运维通道，不是主人的生活语句，跳过。
  // 挪到因果重放判断之后，已经生成过的这一批（重放命中、协议失约重生成）不再多记一遍入睡/吃饭。
  if (observations.statusCardDir && !cachedTurn && (context.trustZone === 'dm' || context.isGroup)) {
    observations.recordStatus(context, modelUserText);
  }

  const {
    persona, rounds, bridgeToolRules, isGroupRequest, providerAttemptTimeline, loopContext, requestLoopContext,
    dmFormatRule, groupModeRules, activeTools, statusBlock, watchBlock, careSystemBlock,
    memoryBlock, memoryManual, uncoveredSummaryBlock, followupBlock, compiledMemory, recalledBlock, recallReceipt,
    messages, contextComponents,
  } = await prepareForegroundContext({ context, autonomous, communication, userContent, userTextForHistory }, ports);
  const renderedReceipt = recallReceipt
    ? activity.track(observations.contributors.recall.submitReceipt(recallReceipt, 'adapter_rendered', { log: logger.sink }))
    : null;

  // chunk emitter 在整个 ask() 生命周期只建一次（不是每个 tool loop 迭代建一次）——
  // 工具调用轮次本身没有 delta.content，emitter 不会因此产生任何分段，状态延续到
  // 真正出文字的那一轮完全没问题，没必要每轮重建
  const emittedChunks = [];
  // provider 流先进入事务内隔离缓冲，候选通过 Safety/截断/contract 校验后才把
  // 安全块交给 daemon。否则被销毁的英文模板会先写进 engine event log，即使
  // history/TG 最后没有发送，也已经形成另一份 durable 污染。
  const emitter = onChunk ? createChunkEmitter((chunk) => emittedChunks.push(chunk)) : null;
  // 私聊流式关掉时不给 tool loop 传 onContent，它就走 _callApi 不流式取字；emitter 照建，最后从 finalText 切段。
  const onContent = emitter && routing.privateStreaming ? (delta) => emitter.push(delta) : null;

  let transactionHadToolSideEffects = false;
  try {
    let sameTurn = isGroupRequest ? { sideEffectResults: new Map() } : null;
    // 主回复后端分派。agyDraft 非空＝agy 出的第一稿，已在替身上预检过 Safety/续写/契约，后面不会再问模型；
    // 为空（没配、owner=api、不在范围、agy 出错或第一稿被打回）就照原样走下面这次 _runToolLoop，用这份 messages 整轮重做。
    // Wagy 那一轮经 MCP 执行过引擎工具、稿子却不能用时，agyDraft 是执行器交 API 接着写出的候选（工具不重做，见 _redoAfterTools）。
    const agyDraft = routing.agy ? await routing.agy.firstDraft({ parts, context, autonomous, cachedContractInvalid, persona,
      bridgeToolRules, dmFormatRule, memoryBlock, memoryManual, uncoveredSummaryBlock, followupBlock, compiledMemory, recalledBlock, statusBlock,
      watchBlock, careSystemBlock, communication, rounds, userTextForHistory, messages, loopContext, onContent, activeTools, groupModeRules,
      // 心跳走 CLI：心跳的让位信号交给 agy 那一轮（主人来了就发 cancel）；私聊、群聊没有心跳能力，是 null
      contextComponents, providerAttemptTimeline, abortSignal: autonomous?.readSignal || null }) : null;
    // 群聊走 CLI：agy 这一轮经工具通道做过的副作用交给 sameTurn，「说查了却没查」的重写那一趟不会再做一遍；
    // agy 那一稿被重写换掉时不写进历史，按「agy 稿被丢」处理，不再按采用推游标
    if (agyDraft?.agySideEffectResults) sameTurn = { ...(sameTurn || {}), sideEffectResults: new Map(agyDraft.agySideEffectResults) };
    let agyDraftReplaced = false;
    let initialCandidate = agyDraft || await routing.runToolLoop(messages, onContent, activeTools, requestLoopContext, sameTurn);
    transactionHadToolSideEffects = Boolean(initialCandidate.toolSideEffects);
    // 只提供查证工具不足以让模型主动查。如果当轮没有网页证据而草稿声称查过或要去查，只重写一次。重写后仍有问题则照发并记日志。
    const groupWebOffered = isGroupRequest && activeTools.some((tool) => tool?.definition?.function?.name === 'web_search');
    // 查证提醒会把草稿再交给模型。先做拒绝检查，不让拒绝稿占用查证重写。
    let stabilizedCandidate = await routing.stabilize(messages, initialCandidate, loopContext);
    const draftText = String(stabilizedCandidate.text || '');
    // 只拿要发出去的 replies[].text 判，look 里写「没查到」不算；解析不出 JSON 时照旧判整份。
    const nudgeKind = !groupWebOffered || initialCandidate.webEvidence ? null
      : GROUP_LOOKUP_CLAIM.test(groupReplyBodies(draftText)) ? 'lookup-claim'
        : GROUP_DISPUTE_CLAIM.test(groupReplyBodies(draftText)) ? 'dispute' : null;
    if (nudgeKind) {
      logger.line(`[group-lookup-claim] kind=${nudgeKind} no usable web evidence; asking once to really search or drop it`);
      const { GROUP_DISPUTE_NUDGE, GROUP_LOOKUP_CLAIM_NUDGE } = requirePersonaSection('group');
      const retryMessages = [...messages,
        { role: 'assistant', content: draftText },
        { role: 'user', content: nudgeKind === 'dispute' ? GROUP_DISPUTE_NUDGE : GROUP_LOOKUP_CLAIM_NUDGE }];
      // 重写那一趟失败（群链超时等）就照发第一稿，不把合格的第一稿一起丢掉、整批重试。
      let retried = null;
      try {
        retried = await routing.runToolLoop(retryMessages, onContent, activeTools, requestLoopContext, sameTurn);
      } catch (error) {
        if (error?.code === 'HEARTBEAT_YIELD') throw error;
        logger.line(`[group-lookup-claim] kind=${nudgeKind} retry failed, sending first draft: ${diagnosticError(error)}`);
        if (error?.toolSideEffects) {
          transactionHadToolSideEffects = true;
          initialCandidate = { ...initialCandidate, toolSideEffects: true,
            toolEffects: [...(initialCandidate.toolEffects || []), ...(error.toolEffects || [])] };
        }
      }
      if (retried) {
        transactionHadToolSideEffects ||= Boolean(retried.toolSideEffects);
        if (agyDraft && !agyDraftReplaced) {
          agyDraftReplaced = true;
          await routing.agy.discardAcceptedDraft(agyDraft.agyTurn, `group-${nudgeKind}`);
        }
        stabilizedCandidate = await routing.stabilize(messages, retried, loopContext);
        if (!retried.webEvidence && GROUP_LOOKUP_CLAIM.test(groupReplyBodies(stabilizedCandidate.text))) {
          logger.line('[group-lookup-claim] retry still claims a lookup without tools; sending as is');
        }
        logger.line(`[group-lookup-claim] kind=${nudgeKind} retry tool_calls=${Number(retried.toolCallsExecuted || 0)}`);
        initialCandidate = { ...retried, toolCallsExecuted: (initialCandidate.toolCallsExecuted || 0) + (retried.toolCallsExecuted || 0),
          toolSideEffects: transactionHadToolSideEffects || Boolean(retried.toolSideEffects),
          toolEffects: [...(initialCandidate.toolEffects || []), ...(retried.toolEffects || [])] };
      }
    }
    if (renderedReceipt) {
      void activity.track(renderedReceipt.then(() => (
        observations.contributors.recall.submitReceipt(recallReceipt, 'provider_submitted', { log: logger.sink })
      )));
    }
    transactionHadToolSideEffects = Boolean(initialCandidate.toolSideEffects);
    const finalCandidate = await routing.repair(messages, stabilizedCandidate, loopContext);
    return await commitForegroundTurn({
      context, communication, emitter, onContent, onChunk, onResultMeta, emittedChunks,
      initialCandidate, stabilizedCandidate, finalCandidate,
      providerAttemptTimeline, cachedContractInvalid, userTextForHistory, sourcePartsForHistory,
      agyDraft, agyDraftReplaced, recallReceipt,
    }, ports);
  } catch (error) {
    if (error?.code === 'HEARTBEAT_YIELD') throw error;
    const failedTimeline = providerAttemptTimeline.snapshot();
    routing.logTimeline(
      failedTimeline,
      'error',
      error?.code || (error?.providerFailure ? 'provider_failure' : 'ask_error'),
      context,
    );
    if (error && typeof error === 'object' && !Object.isFrozen(error)) {
      try { error.providerTimeline = withoutBlockedText(failedTimeline); } catch (_) { /* 只读错误对象就不带 */ }
    }
    if (renderedReceipt) {
      const failureReason = String(error?.code || (error?.providerFailure ? 'provider_failure' : 'ask_error'))
        .toLowerCase().replace(/[^a-z0-9_.-]/g, '_').replace(/^[^a-z]+/, '').slice(0, 64) || 'ask_error';
      void activity.track(renderedReceipt.then(() => (
        observations.contributors.recall.submitReceipt(recallReceipt, 'provider_submitted', { log: logger.sink, failureReason })
      ))).catch(() => {});
    }
    const groupFailure = isGroupRequest && groupGenerationFailure(error);
    if (groupFailure) error.manualRetryOnly = true;
    if (transactionHadToolSideEffects || error?.toolSideEffects) {
      // 工具已经真实执行后，自动重跑整个 durable update 会重复副作用。暂停待人工
      // requeue，而不是为了补一句正文再写一遍日记/记忆。
      error.manualRetryOnly = true;
      if (!groupFailure && !error.operatorNotified && !error.operatorNotificationPending) {
        const receipt = await Promise.resolve(activity.notify(
          requirePersonaSection('ui').TOOL_SIDE_EFFECT_NOTICE,
        )).catch(failure => failure?.durable ? failure : false);
        if (receipt?.durable) {
          error.operatorNotificationPending = receipt.durable;
          void receipt.durable.then(() => { error.operatorNotified = true; });
        } else if (receipt !== false) error.operatorNotified = true;
      }
    }
    if (error?.providerFailure) {
      // 对面回过 HTTP 就不是断网；没回过才去量一次网。
      const offline = !Number.isFinite(error.status) && await circuit.offline?.() === true;
      const trippedNow = circuit.recordFailure(error.message, circuitFailureKey, { offline });
      if (trippedNow) {
        const ui = requirePersonaSection('ui');
        const waiting = circuit.awaitNetwork?.() === true && ui.providerCircuitOffline;
        await Promise.resolve(activity.notify(
          waiting ? ui.providerCircuitOffline(requirePersonaSection('names'))
            : ui.providerCircuitNotice(requirePersonaSection('names'), error.message),
        )).catch(failure => {
          // 取号失败由事件流保留原件并重试。故障随本轮上报，不阻塞原请求退出。
          if (failure?.durable) error.operatorNotificationPending = failure.durable;
          else logger.line?.('[circuit] 断路器通知交接失败：' + (failure?.code || failure?.name));
        });
      }
    } else {
      // provider 已返回结构化响应，只是模型正文/工具/协议不合格；这不是
      // 基础设施连续离线，不能拿一条 poisoned turn 把整座桥熔断。
      // 但也不能当成功清零计数：provider 半死时基础设施失败与内容失败往往
      // 交错出现（500、500、Safety 模板、500、500…），一清零 consecutiveFailures
      // 就永远够不到阈值，断路器在最该保护的场景反而失效。这里既不加也不减。
    }
    throw error;
  }
}

module.exports = { runForegroundTurn };

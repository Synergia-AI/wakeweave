// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { createChunkEmitter } = require('./chunk-emitter.js');
const { heartbeatRuntime } = require('./heartbeat-context');
const { publicationProjection } = require('../history/round-context-projection');
const { autonomousRoundContract } = require('./response-contract-registry.js');
const { withoutBlockedText } = require('./provider-turn-timeline.js');
const { mergeOutputRoutes, foregroundPublicationMeta, reportResultMeta } = require('./turn-publication-meta.js');

// Deliver only the final accepted candidate and preserve the existing append vs
// correction contract. Model-only context cannot enter this port as input text.
async function commitForegroundTurn({
  context, communication, emitter, onContent, onChunk, onResultMeta, emittedChunks,
  initialCandidate, stabilizedCandidate, finalCandidate,
  providerAttemptTimeline, cachedContractInvalid, userTextForHistory, sourcePartsForHistory,
  agyDraft, agyDraftReplaced, recallReceipt,
}, { circuit, history, memory, routing, logger }) {
  const finalText = finalCandidate.text;
  if (emitter) emitter.finish();
  circuit.recordSuccess();
  if (context.trustZone === 'dm' && finalText.length >= routing.completionMarkerMinChars) {
    logger.line(
      `[completion-marker] mode=enforce chars=${finalText.length} `
      + `heart=${routing.outputGuard.hasCompletionMarker(finalText) ? 1 : 0} `
      + `continuations=${Number(finalCandidate.completionMarkerContinuations || 0)} `
      + `finish_reason=${finalCandidate.finishReason || 'null'}`,
    );
  }
  // Safety roll、续写或契约纠正发生时，emittedChunks 仍可能含第一份候选。
  // 候选事务只允许最终稳定版本落盘/重放，所以任何改写都改存单一 final chunk。
  const candidateRewrote = stabilizedCandidate.changed || finalCandidate.changed;
  // 模型可以一边写字一边调工具，带 tool_calls 那一轮的字也进了 emittedChunks，
  // 发给主人的比历史里存的（只有 finalText）多出一段：同一段长话发两遍，或者他自己不记得说过的话。
  // 发出去的分段一律从 finalText 重新切，和历史、合同检查过的那份逐字一致。
  const chunksOfFinal = () => {
    const chunks = [];
    const rebuild = createChunkEmitter((chunk) => chunks.push(chunk));
    rebuild.push(finalText);
    rebuild.finish();
    return chunks;
  };
  const committedChunks = !candidateRewrote && (emittedChunks.length || (emitter && !onContent))
    ? chunksOfFinal()
    : [{ kind: 'content', text: finalText }];
  // 群聊不流式，emittedChunks 缺省为空。逐轮报空会淹没实际缺失流式正文的异常。
  if (!candidateRewrote && emittedChunks.length && JSON.stringify(committedChunks) !== JSON.stringify(emittedChunks)) {
    logger.line(`[stream] 流里的字和最终正文不一致（多半是调工具那一轮也写了字），按最终正文重新分段 emitted=${emittedChunks.length} final=${committedChunks.length}`);
  }
  if (onChunk) {
    for (const chunk of committedChunks) onChunk(chunk);
  }
  const contractRepaired = Number(finalCandidate.contractRepairAttempts || 0) > 0;
  // 写进历史、交给桥的这份不带被拦下的模板原文；原文只进 _logProviderTimeline 那份 0600 的账。
  const providerTimelineSnapshot = withoutBlockedText(providerAttemptTimeline.snapshot());
  const completion = {
    initialFinishReason: initialCandidate.finishReason || null,
    finishReason: finalCandidate.finishReason || null,
    safetyRerolls: Number(stabilizedCandidate.safetyRerolls || 0)
      + (contractRepaired ? Number(finalCandidate.safetyRerolls || 0) : 0),
    continuationAttempts: Number(stabilizedCandidate.continuationAttempts || 0)
      + (contractRepaired ? Number(finalCandidate.continuationAttempts || 0) : 0),
    completionMarkerContinuations: Number(stabilizedCandidate.completionMarkerContinuations || 0)
      + (contractRepaired ? Number(finalCandidate.completionMarkerContinuations || 0) : 0),
    ...(stabilizedCandidate.completionMarkerAccepted
      ? { completionMarkerAccepted: stabilizedCandidate.completionMarkerAccepted } : {}),
    contractRepaired,
    contractRepairAttempts: Number(finalCandidate.contractRepairAttempts || 0),
    contractInitialFailureReason: finalCandidate.contractInitialFailureReason || null,
    toolCallsExecuted: Number(initialCandidate.toolCallsExecuted || 0),
    ...(Number(finalCandidate.providerWrapperRemovedLines || 0) > 0
      ? { providerWrapperRemovedLines: Number(finalCandidate.providerWrapperRemovedLines) }
      : {}),
    ...(providerTimelineSnapshot.attemptCount > 0
      ? { providerTimeline: providerTimelineSnapshot }
      : {}),
    ...(initialCandidate.toolEffects?.length ? { toolEffects: initialCandidate.toolEffects } : {}),
  };
  const historyMetadata = {
    causalIds: context.causalIds,
    source: context.source,
    trustZone: context.trustZone,
    chatId: context.chatId,
    senderId: context.senderId,
    sourceMessageId: context.sourceMessageId,
    chunks: committedChunks,
    sourceParts: sourcePartsForHistory,
    completion,
    outputRoutes: mergeOutputRoutes(finalCandidate.outputRoutes || []),
  };
  const runtime = heartbeatRuntime(context);
  if (runtime) historyMetadata.heartbeat = autonomousRoundContract().roundMetadata(finalText, context, runtime);
  if (communication) historyMetadata.publication = communication.freeze(finalText, committedChunks);
  // 每轮只把可追溯的原始消息随 active history 落盘。语义 packet、抽取、核验、
  // 卡片与投影全部等这批轮次真正折叠后，由独立 memory worker 创建和处理。
  const semanticPacket = memory.enabled
    ? memory.buildPacket(context, userTextForHistory, finalText + publicationProjection({ publication: historyMetadata.publication }))
    : null;
  if (semanticPacket?.rawMessages?.length) {
    historyMetadata.semanticRawMessages = semanticPacket.rawMessages;
  }
  if (cachedContractInvalid) {
    await history.correctTurn(context.causalIds, finalText, {
      ...historyMetadata,
      reason: `response-contract-invalid:${context.responseContract}`,
    });
  } else {
    await history.appendTurn(userTextForHistory, finalText, historyMetadata);
  }
  if (agyDraft && !agyDraftReplaced) await routing.agy.afterCommit(agyDraft); // 写完历史再推 agy 游标（不抛）
  reportResultMeta(onResultMeta, {
    outputRoutes: historyMetadata.outputRoutes,
    // 用户：前端要看见每一轮带进了哪些记忆——把 Hub 召回痕迹编号交给窗口事件。
    // 没召回就不放这一格：结果元信息的形状和以前逐字一致（probe-candidate-pipeline 等按整份比对）。
    ...(recallReceipt ? { recall: { traceId: recallReceipt.traceId, refs: recallReceipt.refs } } : {}),
    replayed: false,
    ...foregroundPublicationMeta(communication, historyMetadata.publication, cachedContractInvalid ? 'correction' : 'append'),
    ...(providerTimelineSnapshot.attemptCount > 0 || providerTimelineSnapshot.notes
      ? { providerTimeline: providerTimelineSnapshot } : {}),
  }, logger.sink);
  routing.logTimeline(providerAttemptTimeline.snapshot(), 'success', null, context);
  return finalText;
}

module.exports = { commitForegroundTurn };

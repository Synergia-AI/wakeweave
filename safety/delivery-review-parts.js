// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const DICE = new Set(['🎲', '🎯', '🏀', '⚽', '🎳', '🎰']);

function createReviewParts(receipts, normalizeText, splitText) {
  const store = receipts.store;
  function partsFor(claim) {
    const effect = claim.effect;
    const actions = receipts.operatorRecords('effectId', effect.effectId);
    const frozen = receipts.plan(effect.effectId);
    const messages = effect.messages || [{ text: effect.text, replyToMessageId: null, replyTargetIsHuman: false }];
    const parts = messages.flatMap((message, index) => {
      const text = normalizeText(message.text);
      return (DICE.has(text.trim()) ? [text] : splitText(text)).map((body, part) => ({
        key: DICE.has(text.trim()) ? `message-${index}:dice` : `message-${index}:part-${part}`,
        text: body, replyToMessageId: part === 0 ? message.replyToMessageId : null,
        replyTargetIsHuman: message.replyTargetIsHuman, messageIndex: index,
      }));
    });
    for (const [index, descriptor] of (claim.artifacts || []).entries()) parts.push({ key: `artifact-${index}`, artifact: descriptor });
    // 正常发送和延迟发送都要先 prepare，再发第一段。只在主人明确选择后才补建计划。
    const { effectId, attemptId, contentHash } = effect;
    const sameParts = frozen && frozen.contentHash === contentHash
      && JSON.stringify(parts.map(p => p.key)) === JSON.stringify(frozen.partKeys);
    const replace = sameParts && claim.failedAttemptId && claim.failedAttemptId === frozen.attemptId
      && !store.get(frozen.attemptId + ':bridge-receipt')
      && receipts.attemptParts(effectId, frozen.attemptId).every(p => p.status === 'failed');
    const targetRestored = effect.sameChatPrimaryId && effect.status === 'failed'
      && effect.errorCode === 'publication_target_conflict';
    const canPrepare = (!frozen || replace)
      && (effect.status === 'dependency_abandoned' || claim.unreportedAttempt === true || targetRestored)
      && !receipts.isDelivering(effectId) && !actions.length && store.available !== false
      && (!store.canDeliver || store.canDeliver(effectId, contentHash))
      && !store.get(effectId + ':deferred') && !store.get(attemptId + ':bridge-plan')
      && !store.get(attemptId + ':bridge-receipt') && !receipts.attemptParts(effectId, attemptId).length
      && parts.every(p => {
        const prior = receipts.part(effectId + ':part:' + p.key);
        return !prior || (replace && prior.attemptId === frozen.attemptId && prior.status === 'failed');
      });
    const conflict = receipts.targetConflict(effect, claim.chatId, frozen);
    const proven = !conflict && Boolean(canPrepare || (sameParts && receipts.reviewPlan(effect, frozen)));
    return parts.map((part, index) => {
      const original = receipts.part(`${effect.effectId}:part:${part.key}`);
      const manualResults = actions.filter(r => r.payload.partKey === part.key && r.payload.contentHash === effect.contentHash
        && (!r.payload.attemptId || r.payload.attemptId === effect.attemptId) && ['attempt', 'result'].includes(r.payload.action));
      const status = effect.status === 'dependency_wait' ? '等待主回复'
        : conflict ? '目标聊天冲突' : !proven ? 'receipt_unavailable' : canPrepare ? 'not_attempted' : original?.status || 'not_attempted';
      return { ...part, number: index + 1, status,
        proven, canPrepare,
        manualOutcome: manualResults.at(-1)?.payload.outcome || null, original: original || null };
    });
  }
  function matching(effect) {
    return receipts.operatorRecords('effectId', effect.effectId).filter(({ payload }) =>
      (!payload.attemptId || effect.attemptId === undefined || payload.attemptId === effect.attemptId)
      && (!payload.contentHash || payload.contentHash === effect.contentHash));
  }
  function disposed(effect, actions = matching(effect)) {
    return actions.some(({ payload }) => payload.action === 'abandon'
      && (effect.source !== 'heartbeat' || payload.attemptId || payload.heldBeforeClaim)
      && (!payload.reason || payload.attemptId || payload.heldBeforeClaim
        || (effect.attemptId === undefined && effect.status === 'delivery_unknown')));
  }
  function visibleOf(effects) {
    return effects.filter(effect => {
      const actions = matching(effect);
      if (receipts.targetConflict(effect, effect.chatId)) return true;
      if (disposed(effect, actions)) return false;
      const manuallyAcked = new Map();
      for (const { payload: p } of actions) {
        if (p.action === 'result' && p.outcome === 'acked') manuallyAcked.set(p.partKey, p.contentHash);
      }
      const plan = receipts.reviewPlan(effect);
      if (!plan) return true;
      return !plan.partKeys.every(key => {
        const original = receipts.part(`${effect.effectId}:part:${key}`);
        return (original?.status === 'acked' && original.attemptId === plan.attemptId)
          || manuallyAcked.get(key) === effect.contentHash;
      });
    });
  }
  return { partsFor, visibleOf, disposed };
}

module.exports = { createReviewParts };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// Read saved ACKs only. No send, queue mutation, or regeneration on a recovery pass.
function rememberPublication({ plan, chatId, receipts, carry }) {
  if (!receipts || !String(chatId).startsWith('-')) return;
  const effect = plan.frozenIntents?.find(e => e.effectId === plan.currentEffectId);
  if (!effect || effect.source !== 'foreground') return;
  const saved = receipts.plan(effect.effectId);
  if (!saved || saved.contentHash !== effect.contentHash) return;
  for (const [index, message] of (effect.messages || [{ text: effect.text }]).entries()) {
    const keys = saved.partKeys.filter(key => key.startsWith(`message-${index}:`));
    const parts = keys.map(key => receipts.part(`${effect.effectId}:part:${key}`));
    if (!parts.length || parts.some(p => p?.status !== 'acked' || p.attemptId !== saved.attemptId)) continue;
    const first = parts[0].result?.result ?? parts[0].result;
    const at = Math.max(...parts.map(p => receipts.store.get(`${p.requestId}:result`)?.at ?? NaN));
    if (String(first?.chat?.id) !== String(chatId) || !Number.isSafeInteger(first.message_id)) continue;
    carry.rememberDelivered({ id: `telegram:${chatId}:${first.message_id}`, text: message.text, at });
  }
}
function rememberLegacy({ inbox, carry, chatId, text, updateIds, deliveryKey }) {
  const dice = ['🎲', '🎯', '🏀', '⚽', '🎳', '🎰'].includes(String(text).trim());
  const key = dice ? deliveryKey : `${deliveryKey}:part-0`;
  const ack = updateIds.map(id => inbox.deliveries?.get(`${Number(id)}:${key}`)).find(Boolean);
  if (!ack || String(ack.chatId) !== String(chatId) || !Number.isSafeInteger(ack.telegramMessageId)) return;
  carry.rememberDelivered({ id: `telegram:${chatId}:${ack.telegramMessageId}`, text, at: Date.parse(ack.at) });
}
module.exports = { rememberPublication, rememberLegacy };

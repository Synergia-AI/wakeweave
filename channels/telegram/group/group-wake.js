// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// 群唤醒策略。
//
// 仅在 config.humanFirstWakeGroupIds 中配置的群启用。其他群沿用原有处理节奏。
// - 真人发言、回复角色或正文点名按通常节奏立即送达。
//   - bot 之间的普通对话：第一条进来起固定攒 5 秒，到点整批送，不因后来的消息顺延。
//     攒着时来了 wakeNow 的消息，整批按普通节奏马上送。
//   - 节拍器在这些群里数「纯 bot 的批叫醒了他几次」，有人说话或他自己的心跳开场清零。
// 次数用完后，机器人消息只记入前情。固定窗口保持短且不顺延，给角色留出接话机会。

// 角色称谓表覆盖常见的名字和昵称。保留宽匹配带来的少量交叉命中，避免漏叫。群唤醒及安静模式共用此表，防止判断不一致。
const { runtimeName } = require('../../../core/contracts/runtime-identity.cjs');

function createGroupWake({ groupIds = [], windowMs = 5000, log = () => {} } = {}) {
  const groups = new Set(groupIds.map(String));
  const window = Math.max(0, Number(windowMs) || 0);
  const wakes = new Map();   // chatId -> 从上次有人说话起，纯 bot 批叫醒了几次

  const enabled = chatId => groups.has(String(chatId));

  // 只看他自己发的正文（不含桥拼上去的「[引用某某：…]」），引用他的消息走 replyToId 判断。
  function isAddressed({ text = '', entities = [], replyToId = '', botId = '', botUsername = '' } = {}) {
    if (botId && String(replyToId) === String(botId)) return true;
    if (botId && entities.some(e => e.type === 'text_mention' && String(e.user?.id) === String(botId))) return true;
    const body = String(text || '');
    if (botUsername && body.toLowerCase().includes(`@${String(botUsername).toLowerCase()}`)) return true;
    return new RegExp(runtimeName('agentMentionPattern'), 'i').test(body);
  }

  const isSlowBatch = pending => pending.length > 0 && pending.every(m => m.senderIsBot && !m.wakeNow);

  // 给 GroupConversationBatcher 的 getTiming：纯 bot 的一批用固定窗口，其余返回 null 走原节奏。
  function timingFor(chatId, state) {
    if (!enabled(chatId) || !isSlowBatch(state?.pending || [])) return null;
    return { singleMessageMs: window, sameSenderIdleMs: window, sameSenderMaxMs: window,
      multiSenderIdleMs: window, multiSenderMaxMs: window };
  }

  const used = chatId => wakes.get(String(chatId)) || 0;
  const reset = chatId => { wakes.set(String(chatId), 0); };
  // limit 为 Infinity 表示不限。
  const canWake = (chatId, limit) => used(chatId) < limit;

  // 一批开始处理时调用：纯 bot 批记一次叫醒。返回记完后的次数（不是纯 bot 批返回 null）。
  function countBatch(chatId, batch, limit) {
    if (!enabled(chatId) || !batch.length || !batch.every(m => m.senderIsBot)) return null;
    const next = used(chatId) + 1;
    wakes.set(String(chatId), next);
    log(`[group-wake] chat=${chatId} bot 叫醒 ${next}/${limit === Infinity ? '不限' : limit} messages=${batch.length}`);
    return next;
  }

  return { enabled, isAddressed, timingFor, canWake, countBatch, reset, used, windowMs: window };
}

module.exports = {
  createGroupWake,
  get ADDRESS_PATTERN() { return new RegExp(runtimeName('agentMentionPattern'), 'i'); },
};

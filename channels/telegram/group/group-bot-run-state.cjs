// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 节拍器的数：/flow 临时放宽 → 节拍器表 → 群文件里的旧数。开启按需唤醒的群把这个数作为唤醒次数。
function createBotLimitPolicy(groupFlow, botLimits) {
  return function currentBotLimit(chatId, groupConfig) {
    const flowLimit = groupFlow.flowLimitFor(chatId);
    const tableLimit = flowLimit ? null : botLimits.limitFor(chatId);
    const legacy = Number(groupConfig?.maxConsecutiveBotMessages || 3);
    return { limit: flowLimit || tableLimit?.limit || legacy, source: flowLimit ? 'flow' : tableLimit?.source || 'legacy' };
  };
}

// 路由和 /flow 只读写本群的计数。开场水位只由心跳回执和入站开场推进。
function createGroupBotRunState({ privateUsers, openingMarks, groupWake, log }) {
  const chats = new Map();

  function get(chatId) {
    return chats.get(chatId)?.count || 0;
  }

  function set(chatId, count) {
    let chat = chats.get(chatId);
    if (!chat) {
      chat = { count, openingId: 0 };
      chats.set(chatId, chat);
    } else {
      chat.count = count;
    }
  }

  // 配置名单中的成员心跳可清零连发计数，不授予用户权限。
  // 必须同时匹配该成员的发送者编号和由桥加在正文开头的心跳标记。
  function isHeartbeatOpening(message) {
    const mark = message?.from?.is_bot === true ? openingMarks.get(String(message.from.id)) : undefined;
    return Boolean(mark) && String(message.text || message.caption || '').startsWith(mark);
  }

  function resetHeartbeatBotRun(chatId, messageId) {
    const id = Number(messageId);
    if (!Number.isSafeInteger(id) || id <= (chats.get(chatId)?.openingId || 0)) return;
    chats.set(chatId, { count: 0, openingId: id });
    groupWake.reset(chatId);
    log(`[heartbeat-opening] chat=${chatId} message=${id} bot run reset`);
  }

  // 群聊连发达到上限时，用户可对群内任意一条消息加表情来清零计数。
  // 这样能恢复成员发言，也省去用户专门发一条打断当前话题的消息。
  //
  // 只认 owner 的表情：别人点表情不该有放行权，否则任何群成员都能解开刷屏保护。
  // 不走 durable inbox：表情是低频、尽力而为的信号，丢一个就丢了，下一个再点。
  // 沿用表情的尽力投递语义。连发数已归零时，紧接着重放同一表情没有副作用。
  function handleReaction(update) {
    const r = update.message_reaction;
    if (!r?.chat || !privateUsers.has(String(r.user?.id || ''))) return;
    // 只在真的加了表情时放行；取消表情（new_reaction 为空）不算。
    if (!Array.isArray(r.new_reaction) || !r.new_reaction.length) return;
    const chatId = String(r.chat.id);
    const had = get(chatId);
    if (!had) return;
    set(chatId, 0);
    groupWake?.reset?.(chatId);
    const emoji = r.new_reaction.map(x => x?.emoji || x?.type).filter(Boolean).join('');
    log(`[reaction] owner 表情放行 chat=${chatId} emoji=${emoji} 连发计数 ${had} → 0`);
  }

  return { get, set, isHeartbeatOpening, resetHeartbeatBotRun, handleReaction };
}
module.exports = { createGroupBotRunState, createBotLimitPolicy };

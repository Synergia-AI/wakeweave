// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../contracts/runtime-identity.cjs');

// legacy-group-history-view.js —— 群消息在历史里的样子：historyLine（一条群消息写进历史、拿去折叠的那一行）
// 和 renderLegacyGroupUserForContext（旧群协议轮给模型看时的净化视图，只改视图、不改原档）。
// 从 channels/telegram/group/group-prompt.js 原样搬来，正文和紧贴的注释逐字不动。
// 它们是历史投影，不是 Telegram 批次协议：core/turn 渲染历史、引擎装配 agy 的 renderRound 都要用，原来只能去渠道里拿。
// historyLine 是 renderLegacyGroupUserForContext 的依赖，一起搬；group-prompt.js 的 buildGroupBatchRequest 从这里引它，并照旧转出 renderLegacyGroupUserForContext。

function historyLine(message) {
  const sentAt = new Date(message.sentAt || message.receivedAt).toISOString();
  const imageNote = (message.images || []).length
    ? ` [图片×${message.images.length}：${message.images.map((image) => image.mimeType || 'image').join(',')}]`
    : '';
  // 折叠要按来源辨认发言者。群友可以改显示名冒用用户身份，因此显示名不足以证明是本人。
  // 只有 owner:true（按 fromId 判）的才多写「本人」。旧历史里没有这个标记，没标记的一律原样，不能反过来把人类标成冒名。
  const shown = message.senderName || message.senderUsername || message.senderId || 'unknown';
  const who = message.owner === true ? `${shown}（本人）` : shown;
  return `[${sentAt}] ${who}`
    + ` (msg#${message.messageId})：${String(message.text || '')}${imageNote}`;
}

function renderLegacyGroupUserForContext(userText) {
  const text = String(userText || '');
  // 协议头必须出现在开头几行。这段重构会丢弃所有不以 `{` 开头的行，而用户
  // 本人是这座桥的开发者，人类在私聊里粘一段旧协议样本来讨论时也能凑齐下面三个
  // 标记——原先只要全文任意位置命中就触发，人类自己的提问正文会被整段剪掉，
  // 角色只看到几行 JSON，答非所问。真实 legacy prompt 里协议头固定在最前面
  // （群聊规则之后的第二行），讨论时前面通常还有人类自己的话。
  const headerIndex = text
    .split('\n')
    .findIndex((line) => line.trimStart().startsWith('这是 Telegram 群“'));
  if (
    headerIndex < 0
    || headerIndex > 2
    || !text.includes('【本批消息')
    || !text.includes('replyToMessageId')
  ) return text;

  const title = text.match(/这是 Telegram 群“([^”]+)”/)?.[1] || runtimeName('familyDisplay');
  const context = [];
  const target = [];
  let zone = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('【前情背景')) {
      zone = 'context';
      continue;
    }
    if (line.startsWith('【本批消息')) {
      zone = 'target';
      continue;
    }
    if (!zone || !line.trim().startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || !parsed.messageId || typeof parsed.text !== 'string') continue;
      const rendered = historyLine({
        messageId: parsed.messageId,
        sentAt: parsed.sentAt,
        senderName: parsed.sender,
        senderUsername: parsed.username,
        senderIsBot: parsed.senderIsBot ?? parsed.bot,
        owner: parsed.owner === true,
        text: parsed.text,
        images: Array.isArray(parsed.images) ? parsed.images : [],
      });
      (zone === 'context' ? context : target).push(rendered);
    } catch (_) {}
  }
  if (!target.length && !context.length) return text;
  return [
    `【Telegram 群聊｜${title}】`,
    ...(context.length ? ['【前情】', ...context] : []),
    '【本批】',
    ...target,
  ].join('\n');
}

module.exports = { historyLine, renderLegacyGroupUserForContext };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { redactTelegramId } = require('../../../core/contracts/telegram-log-redact.cjs');
const { quoteMarker } = require('../media/quoted-images.cjs');

function readTelegramMessageEnvelope(msg, sourceRawText) {
  let rawText = sourceRawText;
  // 将被引用消息注入上下文，避免角色只看到触发词却看不到实际引用内容；引用的是图时也写明（图本身由路由随附件下载）。
  const quoteLine = quoteMarker(msg);
  if (quoteLine) rawText = `${quoteLine}\n${rawText}`;
  const fromId = String(msg.from && msg.from.id);
  const chatId = String(msg.chat && msg.chat.id);
  const senderIsBot = Boolean(msg.from && msg.from.is_bot);
  const senderUsername = String((msg.from && msg.from.username) || '');
  const senderName = [msg.from && msg.from.first_name, msg.from && msg.from.last_name].filter(Boolean).join(' ')
    || senderUsername
    || fromId;
  const isPrivate = msg.chat && msg.chat.type === 'private';
  const isGroup = msg.chat && (msg.chat.type === 'group' || msg.chat.type === 'supergroup');
  return { rawText, fromId, chatId, senderIsBot, senderUsername, senderName, isPrivate, isGroup };
}

function rejectUnauthorizedPrivateMessage(message, privateUsers, canReject) {
  if (message?.chat?.type !== 'private') return false;
  const fromId = String(message.from && message.from.id);
  if (privateUsers.has(fromId)) return false;
  if (canReject && !canReject(message)) return false;
  console.log(`挡掉非授权私聊 from=${redactTelegramId(fromId)}`);
  return true;
}

module.exports = { rejectUnauthorizedPrivateMessage, readTelegramMessageEnvelope };

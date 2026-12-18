// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { deflateRawSync, inflateRawSync } = require('node:zlib');

// 主人的一条消息在收件档里的原文和发出时间。图片、文件只带说明文字；什么字都没有就记成发了东西。
function ownerMessageOf(update, owners) {
  const msg = update?.message || update?.edited_message;
  if (msg?.from?.id == null || !owners.has(String(msg.from.id))) return null;
  const text = String(msg.text || msg.caption || '');
  const media = msg.photo ? '图片' : msg.sticker ? '贴纸' : msg.voice ? '语音' : msg.video ? '视频' : msg.document ? '文件' : null;
  return { text: packText(text), media, sentAt: Number.isFinite(msg.date) ? msg.date * 1000 : null, messageId: msg.message_id ?? null };
}

function packText(text) {
  if (text.length < 1024) return text;
  // UTF-16LE 逐码元保存 JSON 中可能出现的孤立代理项，也保留换代失败后仍需展示的原文。
  const packed = deflateRawSync(Buffer.from(text, 'utf16le'), { level: 1, chunkSize: 1024 });
  // 按 V8 可能使用单字节字符串计算节省，复制到紧凑缓冲，避免挂住 zlib 的输出块。
  return packed.length < text.length / 2 ? Buffer.from(packed) : text;
}

function readOwnerMessage(message) {
  const { text } = message;
  return typeof text === 'string' ? message : { ...message, text: inflateRawSync(text).toString('utf16le') };
}

module.exports = { ownerMessageOf, readOwnerMessage };

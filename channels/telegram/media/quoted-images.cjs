// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

// 回一条消息时，被引用的那条要让他看得见。
//
// Bot API 把被引用的消息整条放在 reply_to_message 里（只有一层，不会再套它自己引用的）。
// 以前只取它的 text/caption：被引用的是一张没配字的图，就什么都没带过去，他眼前只剩一句
// 「我喜欢这个～」，不知道回的是哪张。这里补两件事：
//   · quoteMarker：文字开头照旧写「[引用谁：原话]」，原话是空的图就写「（一张图）」；
//   · downloadQuotedImages：被引用的照片和图片文件下载下来，打上 quoted 标记（原来是谁、哪一条发的），
//     排在这条自己带的图前面。贴纸、动图、视频这次不管，跨群的引用（external_reply）也不管。
// 打了 quoted 标记的图：提示里单独说明是引用的，原物区不把它记到这条的发送者名下。

const QUOTE_TEXT_MAX = 300;

function senderName(message) {
  return message?.from?.first_name || message?.from?.username || message?.sender_chat?.title || '';
}

function isImageDocument(document) {
  return Boolean(document && /^image\//i.test(String(document.mime_type || '')));
}

/** 被引用消息里可以送去看的那部分：只留照片和图片文件，别的附件（贴纸、视频、动图）不带。 */
function quotedImageSource(message) {
  const quoted = message?.reply_to_message;
  if (!quoted || !quoted.message_id) return null;
  if (quoted.chat?.id !== undefined && message.chat?.id !== undefined && String(quoted.chat.id) !== String(message.chat.id)) return null;
  const photo = Array.isArray(quoted.photo) && quoted.photo.length ? quoted.photo : null;
  const document = isImageDocument(quoted.document) ? quoted.document : null;
  if (!photo && !document) return null;
  return {
    message_id: quoted.message_id,
    chat: quoted.chat || message.chat,
    date: quoted.date,
    from: quoted.from,
    ...(photo ? { photo } : { document }),
  };
}

function quoteMarker(message) {
  const quoted = message?.reply_to_message;
  if (!quoted) return '';
  const raw = quoted.text || quoted.caption || '';
  // 形状不明的引用（text/caption 不是字符串）不悄悄转成文字：抛出去，由路由按失败记账。
  if (typeof raw !== 'string') throw new TypeError('reply_to_message 的 text/caption 不是字符串');
  const words = raw.slice(0, QUOTE_TEXT_MAX);
  const hasImage = Boolean(quotedImageSource(message));
  const body = hasImage ? (words ? `${words}（带图）` : '（一张图）') : words;
  return body ? `[引用${senderName(quoted)}：${body}]` : '';
}

async function downloadQuotedImages(message, download, options) {
  const source = quotedImageSource(message);
  if (!source) return { images: [], notes: [] };
  const from = senderName(message.reply_to_message);
  try {
    const result = await download(source, options);
    const images = (result?.images || []).map((image) => ({
      ...image, quoted: true, quotedMessageId: source.message_id, quotedFrom: from,
    }));
    const notes = Array.isArray(result?.notes) ? [...result.notes] : [];
    if (!images.length) notes.push(`引用的 ${from} 那条（#${source.message_id}）里的图没取到，这一轮看不见它。`);
    return { images, notes };
  } catch (error) {
    return { images: [], notes: [`引用的 ${from} 那条（#${source.message_id}）里的图下载失败（${diagnosticError(error)}），这一轮看不见它。`] };
  }
}

function isQuotedImage(image) {
  return Boolean(image && typeof image === 'object' && image.quoted === true);
}

module.exports = { quotedImageSource, quoteMarker, downloadQuotedImages, isQuotedImage };

// SPDX-License-Identifier: AGPL-3.0-only AND MIT
'use strict';

// Portions derived from Codex-tg-Bridge/src/telegram-image-utils.mjs (MIT).
// Copyright (c) 2026 Codex-tg-Bridge contributors. See THIRD_PARTY_NOTICES.md.

const { acceptsImageMime } = require('./attachment-mime.cjs');

function getTelegramMessageText(message) {
  return String(message?.text || message?.caption || '').trim();
}

function getTelegramMessageEntities(message) {
  return message?.entities || message?.caption_entities || [];
}

// Telegram 的预览是实际画面的静态帧，不是 emoji 或菜单描述。原附件仍按文件归档。
function stickerPreviewRef(sticker) {
  const dynamic = sticker.is_video || sticker.is_animated;
  const preview = dynamic ? sticker.thumbnail || (sticker.is_video ? sticker : null) : sticker;
  if (!preview?.file_id) return null;
  return {
    kind: dynamic ? 'sticker-preview' : 'sticker',
    fileId: preview.file_id,
    fileUniqueId: `${sticker.file_unique_id || sticker.file_id}:${preview.file_unique_id || preview.file_id}`,
    width: preview.width || sticker.width || null,
    height: preview.height || sticker.height || null,
    fileSize: preview.file_size || null,
    mimeType: dynamic ? 'image/jpeg' : 'image/webp',
    videoFrame: dynamic && preview === sticker,
  };
}

// lottieFrames 为真：Lottie 贴纸给原件引用（缩略图挂在 fallback 上），由下载层决定拼帧还是退回并写明
// （attachment-bot-api 的 downloadTelegramImages）。默认照旧只给缩略图：没有渲染器的公开适配器走这条。
function getImageRefs(message, { lottieFrames = false } = {}) {
  const refs = [];

  if (Array.isArray(message?.photo) && message.photo.length) {
    const photo = message.photo.at(-1);
    refs.push({
      kind: 'photo',
      fileId: photo.file_id,
      fileUniqueId: photo.file_unique_id || photo.file_id,
      width: photo.width || null,
      height: photo.height || null,
      fileSize: photo.file_size || null,
      mimeType: 'image/jpeg',
    });
  }

  const document = message?.document;
  if (document?.file_id && acceptsImageMime(String(document.mime_type || ''))) {
    refs.push({
      kind: 'document',
      fileId: document.file_id,
      fileUniqueId: document.file_unique_id || document.file_id,
      width: null,
      height: null,
      fileSize: document.file_size || null,
      mimeType: document.mime_type,
      fileName: document.file_name || null,
    });
  }

  const sticker = message?.sticker;
  if (sticker?.is_video && sticker.file_id) {
    // 视频贴纸原来只送 Telegram 的缩略图（动画第一帧），眨眼、探头这些动作看不见。
    // 现在下整段 WEBM，按时间均匀取帧拼成一张（stickerImagePayload 里做）；拼不出来再退回取一帧。
    refs.push({
      kind: 'sticker-frames',
      fileId: sticker.file_id,
      fileUniqueId: `${sticker.file_unique_id || sticker.file_id}:frames16`,
      width: null,
      height: null,
      fileSize: sticker.file_size || null,
      mimeType: 'image/png',
      videoFrames: true,
      preview: sticker.thumbnail?.file_id ? stickerPreviewRef(sticker) : null,
    });
  } else if (lottieFrames && sticker?.is_animated && sticker.file_id) {
    // Lottie（.tgs）贴纸原来也只送缩略图（第一帧）。现在下原件交给注入的渲染器，
    // 按时间均匀取 16 帧拼一张；拼不出来（没注入、出错、超时）退回 fallback 这张缩略图并写明。
    refs.push({
      kind: 'sticker-frames',
      fileId: sticker.file_id,
      fileUniqueId: `${sticker.file_unique_id || sticker.file_id}:frames16`,
      width: null,
      height: null,
      fileSize: sticker.file_size || null,
      mimeType: 'image/png',
      lottieFrames: true,
      fallback: stickerPreviewRef(sticker),
    });
  } else if (sticker?.file_id) {
    const preview = stickerPreviewRef(sticker);
    if (preview) refs.push(preview);
  }

  return refs;
}

function getFileRefs(message) {
  const refs = [];

  const document = message?.document;
  if (document?.file_id && !acceptsImageMime(String(document.mime_type || ''))) {
    refs.push({
      kind: 'document',
      fileId: document.file_id,
      fileUniqueId: document.file_unique_id || document.file_id,
      fileSize: document.file_size || null,
      mimeType: document.mime_type || 'application/octet-stream',
      fileName: document.file_name || 'telegram-file',
    });
  }

  for (const [kind, media] of [
    ['audio', message?.audio],
    ['voice', message?.voice],
    ['video', message?.video],
    ['video_note', message?.video_note],
    ['animation', message?.animation],
    ['sticker', message?.sticker],
  ]) {
    if (!media?.file_id) continue;
    refs.push({
      kind,
      fileId: media.file_id,
      fileUniqueId: media.file_unique_id || media.file_id,
      fileSize: media.file_size || null,
      mimeType: media.mime_type || 'application/octet-stream',
      fileName: media.file_name || `${kind}-${media.file_unique_id || media.file_id}`,
      duration: media.duration || null,
      width: media.width || null,
      height: media.height || null,
    });
  }

  return refs;
}

function hasTelegramImages(message) {
  return getImageRefs(message).length > 0;
}

function hasTelegramFiles(message) {
  return getFileRefs(message).length > 0;
}

function hasTelegramAttachments(message) {
  return hasTelegramImages(message) || hasTelegramFiles(message);
}

function summarizeImages(images = [], notes = []) {
  const parts = [];
  if (images.length) {
    parts.push(`已附带 ${images.length} 张图片视觉输入（图只在收到它的这一轮看得见；之后的轮次里图已经不在了，有人再问图里的字或细节，要直说看不到、请对方重发或回复那张图，不许凭印象补）。`);
    for (const [index, image] of images.entries()) {
      const size = image.width && image.height ? `, ${image.width}x${image.height}` : '';
      parts.push(`图片 ${index + 1}: ${image.mimeType || 'unknown'}${size}`);
      if (image.quoted) parts.push(`这张是引用的 ${image.quotedFrom || '对方'} 那条 #${image.quotedMessageId} 里的图，不是这条自己带的。`);
      if (image.source === 'sticker-preview') parts.push('这是贴纸的真实静态预览帧，不是完整动画；只能按眼前画面描述。');
      if (image.source === 'sticker-frames') parts.push(image.frameCount > 1
        ? `这是动态贴纸：从整段动画里按时间均匀取了 ${image.frameCount} 帧，拼成一张，从左到右、从上到下是先后顺序。`
        : '这是动态贴纸里的一帧，不是完整动画；只能按眼前画面描述。');
    }
  }
  if (notes.length) parts.push(...notes);
  return parts.join('\n');
}

function summarizeFiles(files = [], notes = [], { includeLocalPaths = true } = {}) {
  const parts = [];
  if (files.length) {
    parts.push(includeLocalPaths
      ? `已附带 ${files.length} 个文件，已下载到本机，Agent 可以按路径读取。`
      : `Attached files: ${files.length}. They were archived in Tether's private attachment store.`);
    for (const [index, file] of files.entries()) {
      const size = file.fileSize ? `, ${Math.round(file.fileSize / 1024)}KB` : '';
      const dimensions = file.width && file.height ? `, ${file.width}x${file.height}` : '';
      const duration = file.duration ? `, ${file.duration}s` : '';
      parts.push(
        `文件 ${index + 1}: ${file.fileName || '未命名'} (${file.mimeType || 'unknown'}${size}${dimensions}${duration})`,
      );
      if (includeLocalPaths) parts.push(`本机路径: ${file.path}`);
      if (file.textPreview) {
        parts.push(`文本预览:\n${file.textPreview}`);
      } else if (file.textPreviewStatus && file.textPreviewStatus !== 'ok') {
        parts.push(`文本预览: 未自动抽取（${file.textPreviewStatus}）。`);
      }
    }
  }
  if (notes.length) parts.push(...notes);
  return parts.join('\n');
}

function buildMessageTextWithImages(text, images = [], notes = []) {
  const trimmed = String(text || '').trim();
  const imageSummary = summarizeImages(images, notes);
  if (!imageSummary) return trimmed;
  if (!trimmed) return `（发送了图片）\n${imageSummary}`;
  return `${trimmed}\n\n[图片附件]\n${imageSummary}`;
}

function buildMessageTextWithAttachments(text, images = [], files = [], notes = [], options = {}) {
  const trimmed = String(text || '').trim();
  const imageSummary = summarizeImages(images);
  const fileSummary = summarizeFiles(files, notes, options);
  const summaries = [imageSummary, fileSummary].filter(Boolean).join('\n\n');
  if (!summaries) return trimmed;
  if (!trimmed) return `（发送了附件）\n${summaries}`;
  return `${trimmed}\n\n[附件]\n${summaries}`;
}

module.exports = { getTelegramMessageText, getTelegramMessageEntities, getImageRefs, getFileRefs, hasTelegramImages, hasTelegramFiles, hasTelegramAttachments, summarizeImages, summarizeFiles, buildMessageTextWithImages, buildMessageTextWithAttachments };

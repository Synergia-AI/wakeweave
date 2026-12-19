// SPDX-License-Identifier: AGPL-3.0-only AND MIT
'use strict';

// Portions derived from Codex-tg-Bridge/src/telegram-image-utils.mjs (MIT).
// Copyright (c) 2026 Codex-tg-Bridge contributors. See THIRD_PARTY_NOTICES.md.

const { mimeForExtension, extensionForMime, acceptsImageMime } = require('./attachment-mime.cjs');
const fs = require('node:fs');
const path = require('node:path');
const { MAX_IMAGE_BYTES: DEFAULT_MAX_IMAGE_BYTES } = require('../../../core/contracts/request-parts-contract.js');
const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024;
const { getFileRefs, getImageRefs } = require('./attachment-message.cjs');
const crypto = require('node:crypto');
const { getTelegramApiBase, describeFetchError, fetchTelegramGetFile, fetchTelegramFile, DEFAULT_FETCH_ATTEMPTS, DEFAULT_RETRY_BASE_MS } = require('./attachment-http.cjs');
const { ensurePrivateDir, extensionFor, sanitizeFileName, findCachedAttachment, stickerImagePayload, loadWithStickerPreview, extractTextPreview } = require('./attachment-cache.cjs');
const { lottieStickerPayload, lottieFallbackNote, LOTTIE_GUARD_MS } = require('./sticker-lottie.cjs');

function storeAttachment(filePath, buffer) {
  fs.writeFileSync(`${filePath}.part`, buffer, { mode: 0o600 });
  fs.renameSync(`${filePath}.part`, filePath);
}

function reservedBytes(file, ref, maxBytes) {
  const size = file.file_size || ref.fileSize;
  return Number.isSafeInteger(size) && size > 0 ? size : maxBytes;
}

// 多帧拼图落盘时文件名带「-f帧数」，重放复用缓存时从名字读回帧数（贴纸说明要用）。
function framesFromName(filePath) {
  const match = /-f(\d{1,2})\.[A-Za-z0-9]+$/.exec(String(filePath || ''));
  return match ? { frameCount: Number(match[1]) } : {};
}

async function downloadTelegramImages(message, {
  token,
  cacheDir,
  attachmentBudget,
  log = () => {},
  maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
  fetchImpl = globalThis.fetch,
  maxAttempts = DEFAULT_FETCH_ATTEMPTS,
  retryBaseMs = DEFAULT_RETRY_BASE_MS,
  // 桥装配时注入的 Lottie 渲染器（契约见 sticker-lottie.cjs）；没注入时 Lottie 贴纸退回缩略图并写明。
  renderLottieSticker = null,
  lottieTimeoutMs = LOTTIE_GUARD_MS,
} = {}) {
  const refs = getImageRefs(message, { lottieFrames: true });
  const images = [];
  const notes = [];
  if (message?.sticker && !refs.some(ref => ref.kind.startsWith('sticker'))) {
    notes.push('这张动态贴纸没有可用预览帧，只保留原始附件，没有送入视觉输入。');
  }
  if (!refs.length) return { images, notes };

  if (!token) {
    return { images, notes: ['图片没有下载：缺少 Telegram bot token。'] };
  }

  ensurePrivateDir(cacheDir);
  const api = `${getTelegramApiBase()}/bot${token}`;
  const fileApi = `${getTelegramApiBase()}/file/bot${token}`;
  const chatId = String(message?.chat?.id || 'chat').replace(/[^-0-9A-Za-z_]/g, '_');
  const messageId = String(message?.message_id || Date.now()).replace(/[^0-9A-Za-z_]/g, '_');
  const hashFor = (ref, index) => crypto
    .createHash('sha256')
    .update(`${chatId}:${messageId}:${ref.fileUniqueId}:${index}`)
    .digest('hex')
    .slice(0, 16);
  const tooLarge = index => `第 ${index + 1} 张图片超过 ${Math.round(maxImageBytes / 1024 / 1024)}MB，已跳过。`;

  function fromCache(ref, index) {
    const cached = findCachedAttachment(cacheDir, chatId, messageId, hashFor(ref, index));
    if (!cached) return null;
    return {
      path: cached.path,
      mimeType: mimeForExtension(cached.path) || ref.mimeType || 'application/octet-stream',
      width: ref.width,
      height: ref.height,
      fileSize: cached.size,
      source: ref.kind,
      ...framesFromName(cached.path),
    };
  }

  // 取一张：getFile → 下载 → makePayload 变成图 → 先写 .part 再改名落盘。超过上限返回 null（已记说明）。
  async function fetchImage(ref, index, makePayload) {
    const file = await fetchTelegramGetFile(api, ref.fileId, {
      fetchImpl,
      maxAttempts,
      retryBaseMs,
      timeoutMs: 40000,
      attemptTimeoutMs: 10000,
      log,
      stage: 'image-getFile',
    });
    if (file.file_size && file.file_size > maxImageBytes) {
      notes.push(tooLarge(index));
      return null;
    }

    // 缓存预算：视频取帧、Lottie 拼帧落盘的是另算出来的图，体积和原件无关，按上限预留；写盘时再按实际体积复查。
    const derived = ref.videoFrame || ref.lottieFrames;
    const reservation = attachmentBudget?.reserve(message, cacheDir, derived ? maxImageBytes : reservedBytes(file, ref, maxImageBytes));
    try {
      const downloaded = await fetchTelegramFile(`${fileApi}/${file.file_path}`, {
        fetchImpl,
        maxAttempts,
        retryBaseMs,
        timeoutMs: 60000,
        attemptTimeoutMs: 30000,
        maxBytes: maxImageBytes,
        log,
        stage: 'image-file-download',
      });
      const imagePayload = await makePayload(downloaded);
      const { buffer } = imagePayload;
      if (buffer.length > maxImageBytes) {
        notes.push(tooLarge(index));
        return null;
      }

      const responseMimeType = imagePayload.mimeType;
      const mimeType = acceptsImageMime(responseMimeType)
        ? responseMimeType
        : ref.mimeType || 'application/octet-stream';
      const outPath = path.join(
        cacheDir,
        `${Date.now()}-${chatId}-${messageId}-${hashFor(ref, index)}${imagePayload.frameCount ? `-f${imagePayload.frameCount}` : ''}${ref.kind.startsWith('sticker') ? extensionForMime(mimeType) : extensionFor(file.file_path, mimeType)}`,
      );
      // 先写 .part 再改名：重放复用缓存时不会拿到写了一半的文件
      if (reservation) reservation.write(outPath, buffer, storeAttachment);
      else storeAttachment(outPath, buffer);

      return {
        path: outPath,
        mimeType,
        width: ref.width,
        height: ref.height,
        fileSize: buffer.length,
        source: ref.kind,
        ...(imagePayload.frameCount ? { frameCount: imagePayload.frameCount } : {}),
      };
    } finally {
      reservation?.release();
    }
  }

  // Lottie 拼帧：缓存里有就直接用；没注入渲染器就不白下原件；任何失败只记日志，交给调用方退回缩略图。
  async function lottieFrames(ref, index) {
    const cached = fromCache(ref, index);
    if (cached) return cached;
    if (!renderLottieSticker) return null;
    try {
      return await fetchImage(ref, index, downloaded => lottieStickerPayload(downloaded.buffer, {
        render: renderLottieSticker, maxBytes: maxImageBytes, timeoutMs: lottieTimeoutMs,
      }));
    } catch (error) {
      log(`[sticker] Lottie 贴纸没能拼帧，退回第一帧 chat=${message?.chat?.id || '?'} message=${message?.message_id || '?'}: `
        + `${describeFetchError(error)}`);
      return null;
    }
  }

  for (const [index, entry] of refs.entries()) {
    let ref = entry;
    if (ref.lottieFrames) {
      const tiled = await lottieFrames(ref, index);
      if (tiled) {
        images.push(tiled);
        continue;
      }
      notes.push(lottieFallbackNote(Boolean(ref.fallback)));
      if (!ref.fallback) continue;
      ref = ref.fallback;
    }

    try {
      const noteStart = notes.length;
      const image = (ref.preview && fromCache(ref, index)) || await loadWithStickerPreview(ref, candidate => {
        if (candidate.fileSize > maxImageBytes) {
          notes.push(tooLarge(index));
          return null;
        }
        return fromCache(candidate, index) || fetchImage(candidate, index,
          downloaded => stickerImagePayload(candidate, downloaded, maxImageBytes));
      }, log);
      if (image) {
        if (ref.preview) notes.length = noteStart;
        images.push(image);
      }
    } catch (error) {
      const detail = describeFetchError(error);
      log(
        `图片下载失败 stage=${error.telegramStage || 'unknown'} `
        + `chat=${message?.chat?.id || '?'} message=${message?.message_id || '?'}: ${detail}`,
      );
      notes.push(`第 ${index + 1} 张图片下载失败：${detail}`);
    }
  }

  return { images, notes };
}

async function downloadTelegramFiles(message, {
  token,
  cacheDir,
  attachmentBudget,
  log = () => {},
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  maxPreviewChars = 12000,
  fetchImpl = globalThis.fetch,
  maxAttempts = DEFAULT_FETCH_ATTEMPTS,
  retryBaseMs = DEFAULT_RETRY_BASE_MS,
} = {}) {
  const refs = getFileRefs(message);
  const files = [];
  const notes = [];
  if (!refs.length) return { files, notes };

  if (!token) {
    return { files, notes: ['文件没有下载：缺少 Telegram bot token。'] };
  }

  ensurePrivateDir(cacheDir);
  const api = `${getTelegramApiBase()}/bot${token}`;
  const fileApi = `${getTelegramApiBase()}/file/bot${token}`;
  const chatId = String(message?.chat?.id || 'chat').replace(/[^-0-9A-Za-z_]/g, '_');
  const messageId = String(message?.message_id || Date.now()).replace(/[^0-9A-Za-z_]/g, '_');

  for (const [index, ref] of refs.entries()) {
    if (ref.fileSize && ref.fileSize > maxFileBytes) {
      notes.push(`第 ${index + 1} 个文件超过 ${Math.round(maxFileBytes / 1024 / 1024)}MB，已跳过。`);
      continue;
    }

    let reservation;
    try {
      const cached = findCachedAttachment(
        cacheDir,
        chatId,
        messageId,
        crypto.createHash('sha256').update(`${chatId}:${messageId}:${ref.fileUniqueId}:${index}`).digest('hex').slice(0, 16),
      );
      if (cached) {
        const safeName = sanitizeFileName(ref.fileName, `telegram-file-${index + 1}`);
        const mimeType = ref.mimeType || 'application/octet-stream';
        const preview = extractTextPreview(cached.path, { mimeType, fileName: safeName, maxPreviewChars, log });
        files.push({
          path: cached.path,
          fileName: safeName,
          originalFileName: ref.fileName || null,
          mimeType,
          fileSize: cached.size,
          source: ref.kind,
          duration: ref.duration || null,
          width: ref.width || null,
          height: ref.height || null,
          textPreview: preview.text,
          textPreviewStatus: preview.status,
        });
        continue;
      }
      const file = await fetchTelegramGetFile(api, ref.fileId, {
        fetchImpl,
        maxAttempts,
        retryBaseMs,
        timeoutMs: 40000,
        attemptTimeoutMs: 10000,
        log,
        stage: 'file-getFile',
      });
      if (file.file_size && file.file_size > maxFileBytes) {
        notes.push(`第 ${index + 1} 个文件超过 ${Math.round(maxFileBytes / 1024 / 1024)}MB，已跳过。`);
        continue;
      }

      reservation = attachmentBudget?.reserve(message, cacheDir, reservedBytes(file, ref, maxFileBytes));
      const downloaded = await fetchTelegramFile(`${fileApi}/${file.file_path}`, {
        fetchImpl,
        maxAttempts,
        retryBaseMs,
        timeoutMs: 120000,
        attemptTimeoutMs: 60000,
        maxBytes: maxFileBytes,
        log,
        stage: 'file-download',
      });
      const { buffer } = downloaded;
      if (buffer.length > maxFileBytes) {
        notes.push(`第 ${index + 1} 个文件超过 ${Math.round(maxFileBytes / 1024 / 1024)}MB，已跳过。`);
        continue;
      }

      const responseMimeType = downloaded.mimeType;
      const mimeType = responseMimeType && responseMimeType !== 'application/octet-stream'
        ? responseMimeType
        : ref.mimeType || 'application/octet-stream';
      const hash = crypto
        .createHash('sha256')
        .update(`${chatId}:${messageId}:${ref.fileUniqueId}:${index}`)
        .digest('hex')
        .slice(0, 16);
      const safeName = sanitizeFileName(ref.fileName, `telegram-file-${index + 1}`);
      const outPath = path.join(cacheDir, `${Date.now()}-${chatId}-${messageId}-${hash}-${safeName}`);
      // 先写 .part 再改名：重放复用缓存时不会拿到写了一半的文件
      if (reservation) reservation.write(outPath, buffer, storeAttachment);
      else storeAttachment(outPath, buffer);
      const preview = extractTextPreview(outPath, {
        mimeType,
        fileName: safeName,
        maxPreviewChars,
        log,
      });

      files.push({
        path: outPath,
        fileName: safeName,
        originalFileName: ref.fileName || null,
        mimeType,
        fileSize: buffer.length,
        source: ref.kind,
        duration: ref.duration || null,
        width: ref.width || null,
        height: ref.height || null,
        textPreview: preview.text,
        textPreviewStatus: preview.status,
      });
    } catch (error) {
      const detail = describeFetchError(error);
      log(
        `文件下载失败 stage=${error.telegramStage || 'unknown'} `
        + `chat=${message?.chat?.id || '?'} message=${message?.message_id || '?'}: ${detail}`,
      );
      notes.push(`第 ${index + 1} 个文件下载失败：${detail}`);
    } finally {
      reservation?.release();
    }
  }

  return { files, notes };
}

async function downloadTelegramAttachments(message, {
  token,
  imageCacheDir,
  fileCacheDir,
  attachmentBudget,
  log = () => {},
  maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  maxPreviewChars = 12000,
} = {}) {
  const [{ images, notes: imageNotes }, { files, notes: fileNotes }] = await Promise.all([
    downloadTelegramImages(message, { token, cacheDir: imageCacheDir, attachmentBudget, log, maxImageBytes }),
    downloadTelegramFiles(message, { token, cacheDir: fileCacheDir, attachmentBudget, log, maxFileBytes, maxPreviewChars }),
  ]);

  return {
    images,
    files,
    notes: [...imageNotes, ...fileNotes],
  };
}

module.exports = { downloadTelegramImages, downloadTelegramFiles, downloadTelegramAttachments };

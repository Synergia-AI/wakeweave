// SPDX-License-Identifier: AGPL-3.0-only AND MIT
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

// Portions derived from Codex-tg-Bridge/src/telegram-image-utils.mjs (MIT).
// Copyright (c) 2026 Codex-tg-Bridge contributors. See THIRD_PARTY_NOTICES.md.

const { extensionForMime, acceptsImageMime } = require('./attachment-mime.cjs');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { MAX_IMAGE_BYTES: DEFAULT_MAX_IMAGE_BYTES } = require('../../../core/contracts/request-parts-contract.js');
const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024;
const { getFileRefs, getImageRefs } = require('./attachment-message.cjs');
const { ensurePrivateDir, deterministicAttachmentPath, extensionFor, sanitizeFileName, stickerImagePayload, loadWithStickerPreview, extractTextPreview } = require('./attachment-cache.cjs');

async function downloadTelegramAttachmentsWithApi(message, {
  api,
  imageCacheDir,
  fileCacheDir,
  log = () => {},
  maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  maxPreviewChars = 12000,
} = {}) {
  const images = [];
  const files = [];
  const notes = [];
  const failures = [];
  const imageRefs = getImageRefs(message);
  const fileRefs = getFileRefs(message);
  if (!imageRefs.length && !fileRefs.length) return { images, files, notes };
  if (!api?.call || !api?.downloadFile) {
    throw new Error('Telegram attachment download requires call and downloadFile adapters');
  }
  if (imageRefs.length) ensurePrivateDir(imageCacheDir);
  if (fileRefs.length) ensurePrivateDir(fileCacheDir);

  const download = async (ref, index, maxBytes, cacheDir, type) => {
    if (Number(ref.fileSize || 0) > maxBytes) {
      notes.push(`${type} ${index + 1} exceeded the configured byte limit and was skipped.`);
      return null;
    }
    const remote = await api.call('getFile', { file_id: ref.fileId });
    const file = remote?.result || remote;
    if (!file?.file_path) throw new Error('Telegram getFile omitted file_path');
    if (Number(file.file_size || 0) > maxBytes) {
      notes.push(`${type} ${index + 1} exceeded the configured byte limit and was skipped.`);
      return null;
    }
    const downloaded = await api.downloadFile(file.file_path, { maxBytes });
    const buffer = Buffer.isBuffer(downloaded?.buffer)
      ? downloaded.buffer
      : Buffer.from(downloaded?.buffer || []);
    if (!buffer.length) throw new Error('Telegram attachment download returned zero bytes');
    if (buffer.length > maxBytes) {
      notes.push(`${type} ${index + 1} exceeded the configured byte limit and was skipped.`);
      return null;
    }
    const imagePayload = type === 'image' ? await stickerImagePayload(ref, { buffer, mimeType: downloaded.mimeType }, maxBytes) : { buffer, mimeType: downloaded.mimeType };
    const outputBuffer = imagePayload.buffer;
    const responseMimeType = String(imagePayload.mimeType || '').split(';')[0];
    const detectedMimeType = responseMimeType && responseMimeType !== 'application/octet-stream'
      ? responseMimeType
      : ref.mimeType || 'application/octet-stream';
    const mimeType = type === 'image' && !acceptsImageMime(detectedMimeType)
      ? ref.mimeType || detectedMimeType
      : detectedMimeType;
    if (type === 'image' && !acceptsImageMime(mimeType)) {
      throw new Error(`Telegram image has unsupported MIME type: ${mimeType}`);
    }
    const suffix = type === 'image'
      ? (ref.kind.startsWith('sticker') ? extensionForMime(mimeType) : extensionFor(file.file_path, mimeType))
      : `-${sanitizeFileName(ref.fileName, `telegram-file-${index + 1}`)}`;
    const outPath = deterministicAttachmentPath(cacheDir, message, ref, index, suffix);
    fs.writeFileSync(outPath, outputBuffer, { mode: 0o600 });
    fs.chmodSync(outPath, 0o600);
    return {
      path: outPath,
      mimeType,
      ...(imagePayload.frameCount ? { frameCount: imagePayload.frameCount } : {}),
      fileSize: outputBuffer.length,
      sha256: crypto.createHash('sha256').update(outputBuffer).digest('hex'),
    };
  };

  for (const [index, ref] of imageRefs.entries()) {
    try {
      const noteStart = notes.length;
      const image = await loadWithStickerPreview(ref, async candidate => {
        const result = await download(candidate, index, maxImageBytes, imageCacheDir, 'image');
        return result && { ...result, width: candidate.width, height: candidate.height, source: candidate.kind };
      }, log);
      if (image) {
        if (ref.preview) notes.length = noteStart;
        images.push(image);
      }
    } catch (error) {
      log(`Telegram image download failed message=${message?.message_id || '?'}: ${diagnosticError(error)}`);
      failures.push(error);
    }
  }

  for (const [index, ref] of fileRefs.entries()) {
    try {
      const downloaded = await download(ref, index, maxFileBytes, fileCacheDir, 'file');
      if (!downloaded) continue;
      const fileName = sanitizeFileName(ref.fileName, `telegram-file-${index + 1}`);
      const preview = extractTextPreview(downloaded.path, {
        mimeType: downloaded.mimeType,
        fileName,
        maxPreviewChars,
        log,
      });
      files.push({
        ...downloaded,
        fileName,
        originalFileName: ref.fileName || null,
        source: ref.kind,
        duration: ref.duration || null,
        width: ref.width || null,
        height: ref.height || null,
        textPreview: preview.text,
        textPreviewStatus: preview.status,
      });
    } catch (error) {
      log(`Telegram file download failed message=${message?.message_id || '?'}: ${diagnosticError(error)}`);
      failures.push(error);
    }
  }

  if (failures.length) {
    const error = new AggregateError(
      failures,
      `Telegram attachment download failed for ${failures.length} item(s)`,
    );
    error.code = 'TETHER_ATTACHMENT_DOWNLOAD_FAILED';
    throw error;
  }

  return { images, files, notes };
}

module.exports = { downloadTelegramAttachmentsWithApi };

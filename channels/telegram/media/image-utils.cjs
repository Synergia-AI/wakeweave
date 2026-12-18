// SPDX-License-Identifier: AGPL-3.0-only AND MIT
'use strict';

// Portions derived from Codex-tg-Bridge/src/telegram-image-utils.mjs (MIT).
// Copyright (c) 2026 Codex-tg-Bridge contributors. See THIRD_PARTY_NOTICES.md.

// Compatibility entry for public channel adapters and existing bridge imports.
const message = require('./attachment-message.cjs');
const { extractTextPreview, sanitizeFileName } = require('./attachment-cache.cjs');
const { setTelegramApiBase, resetGetFileHealthForTest, withBoundedFetchRetry } = require('./attachment-http.cjs');
const { downloadTelegramAttachmentsWithApi } = require('./attachment-adapter.cjs');
const { downloadTelegramFiles, downloadTelegramImages, downloadTelegramAttachments } = require('./attachment-bot-api.cjs');

module.exports = { ...message, extractTextPreview, sanitizeFileName, setTelegramApiBase,
  resetGetFileHealthForTest, withBoundedFetchRetry, downloadTelegramAttachmentsWithApi,
  downloadTelegramFiles, downloadTelegramImages, downloadTelegramAttachments };

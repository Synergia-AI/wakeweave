// SPDX-License-Identifier: AGPL-3.0-only AND MIT
'use strict';

// Portions derived from Codex-tg-Bridge/src/telegram-image-utils.mjs (MIT).
// Copyright (c) 2026 Codex-tg-Bridge contributors. See THIRD_PARTY_NOTICES.md.

const path = require('node:path');
const IMAGE_MIME_RE = /^image\/(?:png|jpe?g|webp|gif)$/i;
const MIME_EXTENSIONS = new Map([
  ['image/jpeg', '.jpg'],
  ['image/jpg', '.jpg'],
  ['image/png', '.png'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
]);

function mimeForExtension(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  for (const [mime, mapped] of MIME_EXTENSIONS) if (mapped === ext) return mime;
  return null;
}
function extensionForMime(mime) { return MIME_EXTENSIONS.get(mime); }
function acceptsImageMime(mime) { return IMAGE_MIME_RE.test(mime); }
module.exports = { extensionForMime, mimeForExtension, acceptsImageMime };

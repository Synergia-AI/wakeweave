// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { requireDeploySection } = require('../contracts/deploy-profile.js');
const fs = require('node:fs');
const path = require('node:path');
const { deployPath } = require('../config/deploy-root.js');

// Prepared messages outlive a cross-host handoff, so their absolute cache path
// may name the other host. Translate only known deployment roots; never guess
// by basename, which could bind the wrong attachment.
const LEGACY_IMAGE_CACHE_ROOTS = Object.freeze([
  requireDeploySection('paths').imageCacheRoot1,
  requireDeploySection('paths').imageCacheRoot2,
  requireDeploySection('paths').imageCacheRoot3,
]);

function safeRelative(root, filePath) {
  const relative = path.relative(root, filePath);
  if (
    !relative
    || relative === '..'
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)
  ) return null;
  return relative;
}

function resolveDurableImagePath(filePath, {
  cacheDir = deployPath('telegram-images'),
  exists = fs.existsSync,
} = {}) {
  const original = String(filePath || '');
  if (!original || exists(original)) return original;
  for (const root of LEGACY_IMAGE_CACHE_ROOTS) {
    const relative = safeRelative(root, original);
    if (!relative) continue;
    const candidate = path.resolve(cacheDir, relative);
    if (safeRelative(path.resolve(cacheDir), candidate) && exists(candidate)) return candidate;
  }
  return original;
}

function resolveDurableImages(images = [], options) {
  return images.map((image) => {
    if (!image || typeof image !== 'object') return image;
    const resolved = resolveDurableImagePath(image.path, options);
    return resolved === image.path ? image : { ...image, path: resolved };
  });
}

module.exports = { LEGACY_IMAGE_CACHE_ROOTS, resolveDurableImagePath, resolveDurableImages };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

function normalizeBaseUrl(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
        || url.search || url.hash) return null;
    let pathname = url.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
    if (!pathname.endsWith('/v1')) pathname += '/v1';
    return url.origin + pathname;
  } catch {
    return null;
  }
}

module.exports = { normalizeBaseUrl };

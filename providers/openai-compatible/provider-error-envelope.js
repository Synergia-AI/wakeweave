// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const HAN = '\\u3400-\\u9fff\\uf900-\\ufaff';
const GEMINI_ERROR_BANNER = new RegExp(`\\[Gemini Error: [A-Z_]+\\][^\\n${HAN}]*\\n{0,2}`, 'gu');
function stripGeminiErrorBanners(value) {
  const text = String(value ?? '');
  const stripped = text.replace(GEMINI_ERROR_BANNER, '');
  return { text: stripped, banners: (text.match(GEMINI_ERROR_BANNER) || []).length };
}

module.exports = { stripGeminiErrorBanners };

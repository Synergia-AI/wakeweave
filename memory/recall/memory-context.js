// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const GROUP_CONTEXT_UNCONFIRMED = '记忆服务未确认群场景，未使用结果。\nThe memory service did not confirm the group context. Its result was not used.';

function normalizeHubContext(explicitContext) {
  const value = String(explicitContext || '').trim().toLowerCase();
  if (value === 'dm' || /^group:telegram:-?\d+$/.test(value)) return value;
  return null;
}

function sliceForQuery(text, maxCodePoints) {
  return Array.from(String(text || '')).slice(0, maxCodePoints).join('');
}

module.exports = { GROUP_CONTEXT_UNCONFIRMED, normalizeHubContext, sliceForQuery };

// SPDX-License-Identifier: AGPL-3.0-only AND MIT
'use strict';

// Portions derived from Codex-tg-Bridge/src/group-batcher.mjs (MIT).
// Copyright (c) 2026 Codex-tg-Bridge contributors. See THIRD_PARTY_NOTICES.md.

const { groupDraft } = require('../../../core/turn/group-draft.js');
const { dropSilentRoundText } = require('../../../core/turn/response-contracts.js');

function parseBatchReplies(raw, validMessageIds = []) {
  const draft = groupDraft(raw, validMessageIds);
  if (!draft) return [];
  const replies = dropSilentRoundText(draft.replies);
  if (draft.react) replies._react = draft.react;
  return replies;
}

module.exports = { parseBatchReplies };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { normalizeRequestContext } = require('../turn/request-context.js');
const { isValidResponseContract } = require('../turn/response-contracts.js');
const { foregroundPublicationMeta, mergeOutputRoutes } = require('../turn/turn-publication-meta.js');

function requestContextOf(value) {
  return normalizeRequestContext(value || {}, { allowLegacy: true });
}

// Administrative changes are complete only after the history store commits.
function resetSession(history, request) {
  const { causalIds } = requestContextOf(request);
  return history.reset({ causalIds, operationType: 'reset' });
}

function writeSessionSummary(history, summary, request, operationType) {
  const { causalIds } = requestContextOf(request);
  return history.replace(String(summary || ''), { causalIds, operationType });
}

async function rewindSession(history, request, invalidatePacket) {
  const { sourceMessageId } = requestContextOf(request);
  const result = await history.rewindLastTurn({ sourceMessageId: sourceMessageId ?? null });
  if (result.found && result.semanticPacketId) {
    const invalidate = invalidatePacket();
    if (invalidate) result.semanticInvalidation = invalidate(result.semanticPacketId, 'source_turn_rewound');
  }
  return result;
}

async function recoverCommittedSessionResponse(history, request, publicationIntent) {
  const context = requestContextOf(request);
  if (!context.causalIds.length) return null;
  const coverage = history.causalCoverage(context.causalIds);
  if (coverage.overlap || !coverage.turn) return null;

  const turn = coverage.turn;
  if (context.responseContract && !isValidResponseContract(context.responseContract, turn.assistant, context)) {
    return null;
  }
  await history.restoreUncommittedTurn(turn);
  const communication = publicationIntent(context);
  return {
    assistant: String(turn.assistant || ''),
    ...(Array.isArray(turn.chunks) ? { chunks: structuredClone(turn.chunks) } : {}),
    resultMeta: {
      outputRoutes: mergeOutputRoutes(turn.outputRoutes || []),
      replayed: true,
      ...foregroundPublicationMeta(communication, turn.publication, 'replay'),
    },
  };
}

module.exports = { resetSession, writeSessionSummary, rewindSession, recoverCommittedSessionResponse };

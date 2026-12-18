// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { enqueueFoldedRounds, finishFoldedMemory } = require('../../../memory/fold/folded-memory-maintenance.js');
const { ConversationMemorySnapshot } = require('../../../memory/context/conversation-memory-snapshot.js');
const { runtimeName } = require('../../../core/contracts/runtime-identity.cjs');

const path = require('node:path');
const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');
const { estimateTokens } = require('../../../core/history/conversation-history.js');
const { MemoryCardManager } = require('../../../memory/cards/period/memory-card-manager.js');
const { createFoldCardGenerator } = require('../../../providers/helpers/card-provider-trace.js');
const { selectMemoryCardWriters } = require('./card-writer-composition.js');
const { DEFAULT_MEMORY_POLICY, normalizeMemoryPolicy } = require('../../../core/config/memory-policy.js');
const { createProductionMemoryPolicy, PRODUCTION_SEMANTIC_ENTITIES } = require('../../../core/config/production-memory-policy.js');
const { createSemanticRuntime } = require('./semantic-runtime-composition.js');
const { createSemanticEntityResolver } = require('../../../memory/semantic/semantic-memory-entities.js');
const { sanitizeDerivedMemoryText } = require('../../../memory/context/control-plane-boundary.js');
const {
  normalizeLegacyUserAddressForContext,
  renderLegacyGroupUserForContext,
  sanitizeLegacyGroupSummary,
} = require('../../../channels/telegram/group/group-prompt.js');

function readMemoryContextOptions(opts) {
  const memoryRuntimeRole = opts.memoryRuntimeRole === 'worker' ? 'worker' : 'chat';
  return {
    memoryRuntimeRole,
    // Chat appends the spool and reads current state; the dedicated status
    // worker alone calls models and writes status.json.
    statusCardDir: (opts.statusCardDir && memoryRuntimeRole === 'chat') ? path.resolve(String(opts.statusCardDir)) : null,
    memoryContextSnapshotFile: opts.memoryContextSnapshotFile ? path.resolve(String(opts.memoryContextSnapshotFile)) : null,
    memoryContextSnapshotMaxBytes: Math.max(64 * 1024, Number(opts.memoryContextSnapshotMaxBytes) || 2 * 1024 * 1024),
    // Leave space in the provider input for persona, active raw tail, tools,
    // and output; snapshots and fallback summaries share the remaining input.
    memoryContextInputTargetTokens: Math.max(32_000, Number(opts.memoryContextInputTargetTokens) || 125_000),
    memoryContextTokenBudget: Number(opts.memoryContextTokenBudget) || 180_000,
    memoryLookupResultDir: opts.memoryLookupResultDir ? path.resolve(String(opts.memoryLookupResultDir)) : null,
    enqueueMemoryJob: typeof opts.enqueueMemoryJob === 'function' ? opts.enqueueMemoryJob : null,
  };
}

function createBridgeMemoryParts(opts, { semanticMode, extractorModel, fold, verify, log }) {
  const policy = opts.memoryPolicy || createProductionMemoryPolicy(requirePersonaSection('names'));
  const memoryPolicy = normalizeMemoryPolicy(opts.tetherDefaultCardLayout ? {
    ...policy, files: {
      ...policy.files,
      dayDirectory: DEFAULT_MEMORY_POLICY.files.dayDirectory,
      weekDirectory: DEFAULT_MEMORY_POLICY.files.weekDirectory,
      monthDirectory: DEFAULT_MEMORY_POLICY.files.monthDirectory,
    },
  } : policy);
  const semanticEntities = opts.semanticEntities || PRODUCTION_SEMANTIC_ENTITIES;
  const semanticEntityResolver = createSemanticEntityResolver({ entities: semanticEntities });
  const memoryFoldLogDir = opts.memoryFoldLogDir || path.join(path.dirname(opts.historyFile), '..', runtimeName('foldLogDir'));
  const semanticMemoryDir = opts.semanticMemoryDir ? path.resolve(String(opts.semanticMemoryDir)) : null;
  const semanticMemory = createSemanticRuntime(opts, {
    mode: semanticMode, semanticMemoryDir, semanticEntities, memoryPolicy, extractorModel, log, fold, verify,
  });
  // The fold worker writes this ledger as each 30-round batch folds; the
  // chat process only reads its current state to build context.
  const followups = opts.memoryFollowupLedger === true && opts.memoryCardDir
    ? new (require('../../../memory/context/followup-ledger.js').FollowupLedger)({
      file: path.join(opts.memoryCardDir, 'followups.jsonl'), log,
    })
    : null;
  return {
    memoryPolicy, memoryFoldLogDir, semanticMemoryDir, semanticEntities,
    semanticEntityResolver, semanticMemory, followups,
  };
}

function createBridgeMemoryCards(opts, { history, memoryFoldLogDir, memoryPolicy, fold, readFollowups, log, traceLog }) {
  if (!opts.memoryCardDir) return null;
  return new MemoryCardManager({
    history,
    foldLogDir: memoryFoldLogDir,
    directory: opts.memoryCardDir,
    generateCard: createFoldCardGenerator({ fold, log: traceLog }),
    policy: opts.memoryIntimacyPolicy || 'pending',
    autoGenerate: opts.memoryCardAutoGenerate !== false,
    eventsInSeparateWorker: opts.memoryEventsInSeparateWorker === true,
    characterRoster: opts.characterRoster ?? require('../../../memory/fold/production-fold-messages.js').FAMILY_ROSTER,
    currentFollowups: readFollowups,
    ...selectMemoryCardWriters(opts, log),
    tokenBudget: Number(opts.memoryContextTokenBudget) || 180_000,
    recentWeekCount: Number(opts.memoryRecentWeekCount) || 4,
    estimateTokens,
    // Event cards read literal evidence here; summaries only locate its range.
    transcriptFile: `${opts.historyFile}.transcript.jsonl`,
    memoryPolicy,
    sanitizeSummary: text => sanitizeDerivedMemoryText(sanitizeLegacyGroupSummary(text)),
    renderOwnerForContext: renderLegacyGroupUserForContext,
    normalizeLegacyOwnerAddressForContext: normalizeLegacyUserAddressForContext,
    log,
  });
}

function maintainMemoryCards(client, options) {
  if (!client.memoryCards) return { status: 'disabled' };
  return client.memoryCards.maintainOne(options);
}

function enqueueMemoryRounds(client, rounds) {
  return enqueueFoldedRounds(rounds, client.semanticMemory, client.semanticFoldVerify);
}

function organizeFoldedRounds(client, rounds) {
  const enqueued = client.enqueueFoldedRounds(rounds);
  return finishFoldedMemory(enqueued, {
    verification: client.semanticMemory ? {
      budgetMs: () => client.history.foldVerifyBudgetMs,
      ensure: (ids, options) => client.semanticMemory.ensurePackets(ids, options),
    } : null,
    nextCards: () => client.memoryCards && (() => client.memoryCards.maintainOne()),
    writeSnapshot: () => client.writeMemoryContextSnapshot(),
    log: message => client.log(message),
  });
}

function writeMemoryContextSnapshot(client) {
  return (client.memorySnapshot ??= new ConversationMemorySnapshot()).write(
    client.memoryContextSnapshotFile, client.memoryContextSnapshotMaxBytes,
    { readHistory: () => client.history._load(), tokenBudget: client.memoryContextTokenBudget,
      memoryCards: client.memoryCards, semanticMemory: client.semanticMemory },
  );
}

function readMemoryContextSnapshot(client) {
  return (client.memorySnapshot ??= new ConversationMemorySnapshot()).read(
    client.memoryContextSnapshotFile, client.memoryContextSnapshotMaxBytes, message => client.log(message),
  );
}

function maintainLegacyMemoryCards(client) {
  if (!client.memoryCards) return { status: 'disabled' };
  return client.memoryCards.maintainOne();
}

function invalidateMemoryCards(client, targets, reason) {
  if (!client.memoryCards) throw new Error('分层记忆未启用');
  return client.memoryCards.invalidateCards(targets, reason);
}

module.exports = {
  readMemoryContextOptions, createBridgeMemoryParts, createBridgeMemoryCards,
  maintainMemoryCards, enqueueMemoryRounds, organizeFoldedRounds,
  writeMemoryContextSnapshot, readMemoryContextSnapshot, maintainLegacyMemoryCards,
  invalidateMemoryCards,
};

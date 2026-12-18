// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { CausalIndex } = require('./history-causal-index.js');
const { RawTranscript } = require('./history-raw-transcript.js');
const { ActiveHistoryStore } = require('./history-active-store.js');
const { HistoryTurns } = require('./history-turns.js');

// Runtime hooks can be replaced between turns. Each collaborator sees only its
// declared configuration and effects; none receives the history facade itself.
function settingsFor(owner, names) {
  const settings = {};
  for (const name of names) {
    // Most options never change. Keep the original callback receiver without
    // allocating a new bound function for every round rendered in a fold.
    let current, bound;
    Object.defineProperty(settings, name, { get() {
      const value = owner[name];
      if (typeof value !== 'function') return value;
      if (value !== current) {
        current = value;
        bound = value.bind(owner);
      }
      return bound;
    } });
  }
  return settings;
}

function createCausalIndex(owner) {
  return new CausalIndex(settingsFor(owner, [
    'log', 'transcriptCheckpointFile', 'transcriptFile',
  ]), {
    _scanTranscriptFrom: (...args) => owner._scanTranscriptFrom(...args),
  });
}

function createRawTranscript(owner) {
  return new RawTranscript(settingsFor(owner, [
    'transcriptFile',
  ]), {
    _causalKey: (...args) => owner._causalKey(...args),
    _load: (...args) => owner._load(...args),
    isCausalCommitted: (...args) => owner.isCausalCommitted(...args),
    knownMemorySourceIds: (...args) => owner.knownMemorySourceIds(...args),
    recordAppend: (...args) => owner.causalIndex.recordAppend(...args),
  });
}

function createActiveHistoryStore(owner) {
  return new ActiveHistoryStore(settingsFor(owner, [
    'historyFile', 'stateLockDir',
  ]));
}

function createHistoryTurns(owner) {
  return new HistoryTurns(settingsFor(owner, [
    'historyFile', 'log',
  ]), {
    _appendTranscript: (...args) => owner._appendTranscript(...args),
    _archiveSourceParts: (...args) => owner._archiveSourceParts(...args),
    _causalKey: (...args) => owner._causalKey(...args),
    _commitCausal: (...args) => owner._commitCausal(...args),
    _mutateState: (...args) => owner._mutateState(...args),
    _requestBackgroundFold: (...args) => owner._requestBackgroundFold(...args),
    findTurnByCausalIds: (...args) => owner.findTurnByCausalIds(...args),
    isCausalCommitted: (...args) => owner.isCausalCommitted(...args),
  });
}

function createHistoryArchive(owner, foldPort) {
  return foldPort.createArchive(settingsFor(owner, [
    'foldLogDir', 'historyFile', 'log', 'memoryPolicy', 'summaryHistoryLimit',
    'transcriptAssetDir',
  ]), {
    _mutateState: (...args) => owner._mutateState(...args),
  });
}

function createHistoryFoldCycle(owner, foldPort) {
  return foldPort.createCycle(settingsFor(owner, [
    '_closing', 'activeSoftTokenWatermark', 'activeTargetTokenWatermark',
    'foldExecutionMode', 'hardTokenCap', 'historyFile', 'log', 'memoryPolicy',
    'minimumRawTailRounds', 'onFoldRequested', 'onFolded', 'renderAssistantForContext',
    'renderOwnerForContext', 'roundHardLimit', 'roundsBudget', 'semanticMemoryMode',
    'tokenDrivenFold', 'transcriptFile',
  ]), {
    _appendFoldDiary: (...args) => owner._appendFoldDiary(...args),
    _appendSummaryToData: (...args) => owner._appendSummaryToData(...args),
    _archiveOverflow: (...args) => owner._archiveOverflow(...args),
    _causalKey: (...args) => owner._causalKey(...args),
    _foldPlan: (...args) => owner._foldPlan(...args),
    _foldRangeLabel: (...args) => owner._foldRangeLabel(...args),
    _generateFoldSummary: (...args) => owner._generateFoldSummary(...args),
    _load: (...args) => owner._load(...args),
    _localTimeLabel: (...args) => owner._localTimeLabel(...args),
    _mutateState: (...args) => owner._mutateState(...args),
    _proofreadFoldSummary: (...args) => owner._proofreadFoldSummary(...args),
    _summaryMetadata: (...args) => owner._summaryMetadata(...args),
  });
}

function createFoldReview(owner, foldPort) {
  return foldPort.createReview(settingsFor(owner, [
    '_closing', 'foldAlert', 'foldCorrection', 'foldVerifyAbandonAfterMs',
    'foldVerifyBudgetMs', 'foldVerifyCooldownMs', 'foldVerifyMaxRounds',
    'foldVerifyRetryLimit', 'log', 'semanticVerifiedText', 'semanticVerifyBatch',
  ]), {
    _mutateState: (...args) => owner._mutateState(...args),
    getData: (...args) => owner.getData(...args),
  });
}

function createFoldSummary(owner, foldPort) {
  return foldPort.createSummary(settingsFor(owner, [
    '_closing', 'apiKey', 'backendUrl', 'buildFoldMessages', 'fetchImpl', 'foldAlert',
    'foldAssistantLabel', 'foldEntityDisplayNames', 'foldModel', 'foldOwnerLabel',
    'foldProofread', 'foldRequest', 'foldSummaryMaxChars', 'foldTimeoutMs',
    'foldVerifyRetryLimit', 'log', 'memoryPolicy', 'renderAssistantForContext',
    'renderOwnerForContext', 'sanitizeSummary', 'semanticFold', 'semanticMemoryMode',
  ]), {
    _load: (...args) => owner._load(...args),
  });
}

module.exports = {
  createCausalIndex,
  createRawTranscript,
  createActiveHistoryStore,
  createHistoryTurns,
  createHistoryArchive,
  createHistoryFoldCycle,
  createFoldReview,
  createFoldSummary,
};

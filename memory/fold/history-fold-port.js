// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { HistoryArchive } = require('./history-archive.js');
const { HistoryFoldCycle } = require('./history-fold-cycle.js');
const { FoldReview } = require('./history-fold-review.js');
const { FoldSummary } = require('./history-fold-summary.js');

/** @type {import('../../core/contracts/fold-port.js').FoldPort} */
const historyFoldPort = Object.freeze({
  createArchive: (options, effects) => new HistoryArchive(options, effects),
  createCycle: (options, effects) => new HistoryFoldCycle(options, effects),
  createReview: (options, effects) => new FoldReview(options, effects),
  createSummary: (options, effects) => new FoldSummary(options, effects),
});

module.exports = { historyFoldPort };

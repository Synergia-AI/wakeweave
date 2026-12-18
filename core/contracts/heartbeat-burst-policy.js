// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const BURST = Object.freeze({
  threshold: 0.95, gapMs: 60000, releaseIndex: 3, maxMessages: 5,
  retryCooldownMs: 3600000, undeliveredGiveUpMs: 10 * 60000, burstTimeoutMs: 45 * 60000,
});

module.exports = { BURST };

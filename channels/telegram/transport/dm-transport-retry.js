// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 只在有证据证明未建连时快速重试。写出后的断线仍需复核。
const { isConnectPhaseFailure } = require('../../../core/durable/connect-phase-failure');

function isConnectionDrop(error) {
  if (!error || error.status != null || error.deliveryUnknown || error.telegramDeliveryUnknown) return false;
  if (['TimeoutError', 'AbortError'].includes(error.name)) return false;
  return isConnectPhaseFailure(error);
}

module.exports = { isConnectionDrop };

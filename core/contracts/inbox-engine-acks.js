// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

function engineAckRecords(prior, includeCurrent = false) {
  const values = [...(prior?.engineAcks || [])];
  if (includeCurrent && prior?.engineRecovery?.requestId) values.push(prior.engineRecovery);
  return [...new Map(values.map(item => [item.requestId, item])).values()];
}

module.exports = { engineAckRecords };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 底层错误码：fetch failed 只说「失败了」，原因在 cause（或 cause.errors）里
function transportCause(error) {
  const codes = require('../../../core/durable/telegram-error-diagnostics').telegramErrorDiagnostics(error).transportCodes;
  return codes.length ? ' [' + codes.join(',') + ']' : '';
}

module.exports = { transportCause };

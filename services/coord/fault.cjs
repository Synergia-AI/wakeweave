// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

function fault(status, code, message, extra = {}) {
  const error = new Error(message || code); error.status = status; error.code = code; Object.assign(error, extra); return error;
}

module.exports = { fault };

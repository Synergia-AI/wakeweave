// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

module.exports = locale => Object.freeze({
  ...require('./ui-telegram.js')(locale),
  ...require('./ui-bridge.js'),
  ...require('./ui-terminal.js'),
  ...require('./ui-maintenance.js'),
  ...require('./ui-memory-repair.js'),
});

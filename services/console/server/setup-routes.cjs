// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { saveAgyStep } = require('./agy-routes.cjs');

function setupRoutes({ setup, agy, setTelegram, remember, serial, mark }) {
  return {
    'GET /setup/state': () => setup.state(),
    'PUT /setup/telegram': mark('telegram', ({ body }) => {
      remember(body.botToken);
      return setTelegram(body);
    }),
    'POST /setup/finish': serial(({ body }) => setup.finish(body)),
    'POST /setup/agy': serial(({ body }) => saveAgyStep(body, agy, setup.setAgy)),
  };
}

module.exports = { setupRoutes };

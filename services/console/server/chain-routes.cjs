// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

function chainRoutes(chains, mark) {
  return {
    'GET /chains': () => chains.get(),
    'PUT /chains': mark('chains', ({ body }) => chains.set(body)),
  };
}

module.exports = { chainRoutes };

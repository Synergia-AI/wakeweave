// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

function createStationRoutes({ stations, remember, serial }) {
  const routes = {
    'GET /stations': () => stations.list(),
    'POST /stations': serial(({ body }) => {
      remember(body.apiKey);
      return stations.add(body);
    }),
  };

  function match(method, route) {
    const station = /^\/stations\/([a-z0-9-]{2,32})(\/verify)?$/u.exec(route);
    if (!station) return;
    const [, id, verify] = station;
    if (verify && method === 'POST') return serial(({ body }) => stations.verify(id, body));
    if (!verify && method === 'PATCH') return serial(({ body }) => {
      remember(body.apiKey);
      return stations.update(id, body);
    });
    if (!verify && method === 'DELETE') return serial(() => stations.remove(id));
  }

  return { routes, match };
}

module.exports = { createStationRoutes };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { installedDeployProfile } = require('../../../core/contracts/deploy-profile.js');
const { providerStations } = require('../provider-stations.js');
const { stationView, keepsSecret } = require('./station-view.js');

function readEnvironment(root) {
  const env = { ...process.env };
  for (const file of ['.env', '.env.openrouter']) {
    let input;
    try {
      input = fs.readFileSync(path.join(root, file), 'utf8');
    } catch {
      // 与引擎一致，缺少凭据文件时还有其他凭据来源。
      continue;
    }
    for (const line of input.split('\n')) {
      const match = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
      if (match) env[match[1]] = match[2];
    }
  }
  return env;
}

function builtinViews(root) {
  const env = readEnvironment(root);
  const views = [];
  for (const station of providerStations) {
    const key = env[station.keyEnv];
    if (!key) continue;
    const endpoint = station.endpoint
      ? installedDeployProfile()?.endpoints?.[station.endpoint]
      : env[station.urlEnv];
    let baseUrl = '';
    if (endpoint && keepsSecret(endpoint, key)) {
      try {
        const url = new URL(endpoint);
        baseUrl = url.origin + url.pathname.replace(/\/chat\/completions\/?$/, '').replace(/\/$/, '');
      } catch { /* 没有有效地址时交给控制台显示空值。 */ }
    }
    views.push(stationView({
      id: station.name, label: station.name, baseUrl, apiStyle: 'openai-chat', models: [], verification: null,
    }, key, 'builtin'));
  }
  return views;
}

function builtinStationIds() {
  return new Set(['fold-endpoint', ...providerStations.map(({ name }) => name)]);
}

module.exports = { builtinViews, builtinStationIds, readEnvironment };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');
const { backgroundProviderStations, buildProviders } = require('./provider-stations.js');

function backgroundProviders({ env = {}, config = {}, root, stationLabel = (key) => key, session = runtimeName('foldSessionHeader') } = {}) {
  return buildProviders(backgroundProviderStations, { env, config, root, stationLabel, session });
}

// 按 config.foldModelChain 的顺序给出后台档位。链里不是后台站、或没配 key 的档跳过并记一行。
function backgroundChainTiers({ env = {}, config = {}, root, session = runtimeName('foldSessionHeader'), log = () => {} } = {}) {
  const providers = new Map(backgroundProviders({ env, config, root, session }).map((p) => [p.name, p]));
  const tiers = [];
  for (const spec of Array.isArray(config.foldModelChain) ? config.foldModelChain : []) {
    const match = String(spec || '').trim().match(/^([A-Za-z][\w-]*)\s*:\s*(.+)$/);
    const provider = match && providers.get(match[1].toLowerCase());
    if (!provider) {
      log(`[background-stations] 折叠链里的「${spec}」不是后台站或没配 key，跳过`);
      continue;
    }
    tiers.push({
      station: provider.name,
      name: provider.name,
      url: provider.url,
      apiKey: provider.apiKey,
      model: match[2].trim(),
      extraHeaders: { ...(provider.extraHeaders || {}) },
      extraBody: { ...(provider.extraBody || {}) },
    });
  }
  return tiers;
}

module.exports = { backgroundProviders, backgroundChainTiers };

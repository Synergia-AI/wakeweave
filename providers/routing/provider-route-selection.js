// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

function parseStationModel(spec) {
  const match = String(spec || '').trim().match(/^([A-Za-z][\w-]*)\s*:\s*(.+)$/);
  if (!match) return null;
  const model = match[2].trim();
  return model ? { station: match[1].toLowerCase(), model } : null;
}

// A prefix only names a cross-station route if the station is registered.
// Otherwise the caller keeps the literal model on its own provider chain.
function resolveCrossStation(spec, registry) {
  const route = parseStationModel(spec);
  if (!route) return null;
  const provider = registry.get(route.station);
  return provider ? { provider, model: route.model } : null;
}

function resolveFoldCandidate(spec, registry, endpoint) {
  const route = parseStationModel(spec);
  if (!route) return null;
  if (route.station === 'fold-endpoint') return { kind: 'endpoint', ...route, provider: endpoint };
  const provider = registry.get(route.station);
  return provider ? { kind: 'provider', ...route, provider } : null;
}

function modelChange(target, model, providers, resolve) {
  const value = String(model || '').trim() || null;
  if (target === 'group') return { receipt: { target, model: value } };
  if (!value) throw new Error('主模型不能为空');
  const route = resolve(value);
  if (!route) return { receipt: { target: 'main', model: value } };

  // Move only the first matching route to the front. Other configured
  // backup models for the same station are still distinct backup slots.
  const station = String(route.provider.name).toLowerCase();
  const head = { ...route.provider, model: route.model };
  const rest = [...providers];
  const replaceAt = rest.findIndex(provider => String(provider.stationKey || provider.name).toLowerCase() === station);
  if (replaceAt >= 0) rest.splice(replaceAt, 1);
  const changed = [head, ...rest];
  return { providers: changed, receipt: { target: 'main', model: head.model, station, chain: changed.map(p => p.name) } };
}

function describeConfiguredModels({ providers, groupModel, foldModelChain, foldEndpoint, foldModel }, groupHealth) {
  return {
    main: providers[0]?.model || null,
    chain: providers.map(provider => provider.model),
    group: groupModel,
    fold: foldModelChain[0] || (foldEndpoint ? `${foldEndpoint.model}（专用端点）` : foldModel),
    foldChain: [...foldModelChain],
    ...groupHealth(),
  };
}

function shouldReturnToPrimary(index, until) {
  return index !== 0 && (!until || Date.now() >= until);
}

function providerIndices(providers, active, disabledProviderNames) {
  const disabled = disabledProviderNames instanceof Set ? disabledProviderNames
    : new Set((Array.isArray(disabledProviderNames) ? disabledProviderNames : [])
      .map(name => String(name).trim().toLowerCase()));
  return providers.map((_, offset) => (active + offset) % providers.length)
    .filter(index => !disabled.has(String(providers[index]?.name || '').toLowerCase()));
}

module.exports = {
  describeConfiguredModels, modelChange, providerIndices, resolveCrossStation, resolveFoldCandidate, shouldReturnToPrimary,
};

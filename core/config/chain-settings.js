// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { installedDeployProfile } = require('../contracts/deploy-profile.js');
const { runtimeName } = require('../contracts/runtime-identity.cjs');
const { DeploymentConfigError, parseDeploymentJson } = require('./deployment-json.cjs');
const { createConfigJsonStore } = require('./config-json-store.js');
const { conflict, withConfigWriteLock } = require('./config-write-lock.js');
const { applyChainMainToConfig } = require('./model-settings.js');

const DEFAULT_GROUP_TIMEOUT = 20_000;
const stationPattern = /^[a-z][a-z0-9-]{1,31}$/;

function revisionOf(config) {
  const revision = config.revision ?? 0;
  if (!Number.isSafeInteger(revision) || revision < 0) throw new DeploymentConfigError('revision', '应为非负整数');
  return revision;
}

function invalid(field, reason) {
  return Object.assign(new Error(reason), { code: 'invalid', field, reason });
}

function format({ station, model }) {
  return station + ':' + model;
}

function readEntry(spec, primary, stations) {
  if (typeof spec !== 'string' || !spec.trim()) return null;
  const match = spec.trim().match(/^([A-Za-z][\w-]*)\s*:\s*(.+)$/);
  const station = match?.[1].toLowerCase();
  if (match && (!primary || stations.has(station))) return { station, model: match[2].trim() };
  return primary ? { station: primary, model: spec.trim() } : null;
}

function readEntries(specs, primary, stations) {
  return (Array.isArray(specs) ? specs : []).map((spec) => readEntry(spec, primary, stations)).filter(Boolean);
}

function legacyMain(config, primary, stations) {
  if (!primary) return [];
  if (config.enableProviderFailover !== true && Array.isArray(config.modelChain) && config.modelChain.length > 1) {
    return config.modelChain.map((model) => ({ station: primary, model }));
  }
  const order = config.enableProviderFailover === true && Array.isArray(config.providerFailoverOrder)
    ? config.providerFailoverOrder.map((name) => String(name).toLowerCase())
    : [primary];
  return order.flatMap((station) => {
    const field = station === 'openrouter' ? 'openRouterModel' : station + 'Model';
    const model = config[field] || config.modelPresets?.[station]?.main
      || stations.get(station)?.models[0] || (station === primary ? config.model : null);
    return typeof model === 'string' && model.trim() ? [{ station, model: model.trim() }] : [];
  });
}

function readChains(config, library) {
  const privateRoutes = readEntries(config.privateModelChain);
  const available = library.list().stations;
  const stations = new Map(available.map((station) => [station.id, station]));
  const defaultStation = available.find(({ status }) => status === 'ok')?.id;
  const primary = privateRoutes[0]?.station || String(config.primaryProvider || defaultStation || '').toLowerCase();
  const groupRoutes = new Set([
    ...stations.keys(), ...Object.keys(config.modelPresets || {}), ...privateRoutes.map(({ station }) => station), primary,
  ]);
  return {
    revision: revisionOf(config),
    main: privateRoutes.length ? privateRoutes : legacyMain(config, primary, stations),
    group: {
      primary: readEntry(config.groupModel, primary, groupRoutes),
      fallback: readEntries(config.groupModelChain, primary, groupRoutes),
      slowTimeoutMs: Math.max(1, Number(config.groupSlowTimeoutMs) || DEFAULT_GROUP_TIMEOUT),
    },
    background: readEntries(config.foldModelChain),
  };
}

function validateChain(routes, field, stations) {
  if (!Array.isArray(routes)) throw invalid(field, '需要线路数组。');
  const seen = new Set();
  for (const [index, entry] of routes.entries()) {
    const at = field + '.' + index;
    const station = stations.get(entry?.station);
    if (!stationPattern.test(entry?.station) || station?.status !== 'ok') {
      throw invalid(at + '.station', '需要已验证的站点。');
    }
    if (field === 'background' && station.source === 'library'
        && installedDeployProfile() && installedDeployProfile().stationLibrary?.background !== true) {
      throw invalid(at + '.station', '该部署档案未启用线路库后台站。');
    }
    if (field === 'background' && station.source === 'builtin'
        && !['A', 'B', 'C', 'D'].some((letter) => runtimeName('backgroundStation' + letter) === entry.station)) {
      throw invalid(at + '.station', '该内置站未接入后台工作进程。');
    }
    if (typeof entry.model !== 'string' || !entry.model || entry.model !== entry.model.trim()
        || /[\r\n\0]/.test(entry.model) || (station.models.length && !station.models.includes(entry.model))) {
      throw invalid(at + '.model', '需要此站支持的模型名。');
    }
    const key = format(entry);
    if (seen.has(key)) throw invalid(at, '同一条链不能重复站点和模型。');
    seen.add(key);
  }
}

function applyChains(config, { main, group, background }) {
  config.modelPresets ??= {};
  const head = main[0];
  for (const entry of [...main].reverse()) {
    const previous = Object.hasOwn(config.modelPresets, entry.station) ? config.modelPresets[entry.station] : {};
    Object.defineProperty(config.modelPresets, entry.station, {
      value: { ...previous, main: entry.model }, enumerable: true, configurable: true, writable: true,
    });
  }
  applyChainMainToConfig(config, head.station, head.model);
  config.privateModelChain = main.map(format);
  config.enableProviderFailover = main.length > 1;
  config.providerFailoverOrder = [...new Set(main.map(({ station }) => station))];
  if (Array.isArray(config.modelChain)) config.modelChain = config.model ? [config.model] : [];
  config.groupModel = group.primary ? format(group.primary) : null;
  config.groupModelChain = group.fallback.map(format);
  config.groupSlowTimeoutMs = group.slowTimeoutMs;
  config.foldModelChain = background.map(format);
}

function createChainSettings({ root, library }) {
  const file = path.join(root, 'config.json');
  const store = createConfigJsonStore(file, { parse: parseDeploymentJson });
  function get() {
    return readChains(store.read(), library);
  }
  return {
    get,
    set(input) {
      return withConfigWriteLock(fs.realpathSync(file), () => {
        try {
          return store.update((config) => {
            const revision = revisionOf(config);
            if (input?.expectedRevision !== revision) throw conflict();
            const { main, group, background } = input;
            if (!Array.isArray(main) || main.length < 1 || main.length > 8) {
              throw invalid('main', '主链需要 1–8 档。');
            }
            if (!group || (group.primary !== null && typeof group.primary !== 'object')
                || !Array.isArray(group.fallback)) {
              throw invalid('group', '需要群聊首选和备用线路。');
            }
            if (!Number.isSafeInteger(group.slowTimeoutMs) || group.slowTimeoutMs < 1) {
              throw invalid('group.slowTimeoutMs', '需要正整数毫秒数。');
            }
            const stations = new Map(library.list().stations.map((station) => [station.id, station]));
            validateChain(main, 'main', stations);
            validateChain(group.primary === null ? group.fallback : [group.primary, ...group.fallback], 'group', stations);
            validateChain(background, 'background', stations);
            applyChains(config, input);
            config.revision = revision + 1;
            return { revision: config.revision };
          });
        } catch (error) {
          if (error.code === 'CONFIG_CONFLICT') throw conflict();
          throw error;
        }
      });
    },
    usedBy(stationId) {
      const { main, group, background } = get();
      return Object.entries({ main, group: [group.primary, ...group.fallback], background })
        .filter(([, routes]) => routes.some((entry) => entry?.station === stationId)).map(([chain]) => chain);
    },
  };
}

module.exports = { createChainSettings };

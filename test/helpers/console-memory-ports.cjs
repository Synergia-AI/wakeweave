// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { installedDeployProfile } = require('../../core/contracts/deploy-profile.js');
const { providerStations } = require('../../providers/routing/provider-stations.js');

function fail(code, fields = {}) {
  throw Object.assign(new Error(code), { code, ...fields });
}

function createStationLibrary({ verifier, now = () => new Date(), env = process.env } = {}) {
  const records = new Map();
  const keys = new Map();
  let revision = 0;
  const copy = structuredClone;
  const hint = key => '…' + (key.length > 4 ? key.slice(-4) : '');
  const reserved = new Set(providerStations.map(station => station.stationKey));

  function builtins() {
    return providerStations.flatMap(({ stationKey: id, keyEnv, urlEnv, endpoint }) => {
      const key = env[keyEnv];
      if (!key) return [];
      const baseUrl = env[urlEnv] ?? installedDeployProfile()?.endpoints?.[endpoint] ?? '';
      return [{ id, label: id, baseUrl, apiStyle: 'openai-chat', source: 'builtin',
        keyHint: hint(key), models: [], status: 'ok', verification: null }];
    });
  }

  function get(id) {
    const station = records.get(id);
    if (!station && builtins().some(item => item.id === id)) fail('forbidden');
    if (!station) fail('not_found');
    return station;
  }

  function stationId(label) {
    const base = label.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '').slice(0, 32);
    const slug = base.length < 2 ? 'station' : base;
    let id = slug;
    for (let index = 2; records.has(id) || reserved.has(id); index++) {
      const suffix = `-${index}`;
      id = slug.slice(0, 32 - suffix.length) + suffix;
    }
    return id;
  }

  function check(input, required) {
    for (const field of ['label', 'baseUrl', 'apiKey', 'apiStyle', 'probeModel']) {
      if (input[field] === undefined && !required.includes(field)) continue;
      if (typeof input[field] !== 'string' || !input[field].trim()) fail('invalid', { field });
    }
    if (input.baseUrl !== undefined) {
      let address;
      try {
        address = new URL(input.baseUrl);
      } catch {
        fail('invalid', { field: 'baseUrl' });
      }
      if (!['https:', 'http:'].includes(address.protocol) || address.username || address.password
          || address.search || address.hash) fail('invalid', { field: 'baseUrl' });
      return address.href.replace(/\/+$/u, '');
    }
  }

  async function validate(station, apiKey, probeModel) {
    const { baseUrl, apiStyle } = station;
    const signal = AbortSignal.timeout(8000);
    const verification = verifier
      ? await verifier.verify({ baseUrl, apiKey, apiStyle, probeModel, signal })
      : { ok: false, method: null, models: [], at: now().toISOString(),
        error: { kind: 'needs_probe_model' } };
    return { ...station, models: verification.models, status: verification.ok ? 'ok' : 'failed', verification };
  }

  function store(station, apiKey) {
    records.set(station.id, copy(station));
    keys.set(station.id, apiKey);
    revision++;
    return { station: copy(station), verification: copy(station.verification) };
  }

  return {
    list: () => ({ revision, stations: [...builtins(), ...Array.from(records.values(), station => copy(station))] }),
    async add(input) {
      const baseUrl = check(input, ['label', 'baseUrl', 'apiKey']);
      const { label, apiKey, apiStyle = 'openai-chat', probeModel } = input;
      const station = await validate({ label, baseUrl, apiStyle, source: 'library',
        keyHint: hint(apiKey) }, apiKey, probeModel);
      return store({ id: stationId(label), ...station }, apiKey);
    },
    async update(id, patch) {
      const previous = get(id);
      const baseUrl = check(patch, []) ?? previous.baseUrl;
      const apiKey = patch.apiKey ?? keys.get(id);
      const next = { ...previous, label: patch.label ?? previous.label, baseUrl, keyHint: hint(apiKey) };
      return store(baseUrl !== previous.baseUrl || apiKey !== keys.get(id)
        ? await validate(next, apiKey, patch.probeModel) : next, apiKey);
    },
    async verify(id, { probeModel } = {}) {
      const station = get(id);
      check({ probeModel }, []);
      const key = keys.get(id);
      return store(await validate(station, key, probeModel), key);
    },
    remove(id, { usedBy = [] } = {}) {
      get(id);
      if (usedBy.length) fail('in_use', { usedBy });
      records.delete(id);
      keys.delete(id);
      revision++;
    },
  };
}

function createChainSettings({ library }) {
  let state = { revision: 0, main: [], group: { primary: null, fallback: [], slowTimeoutMs: 8000 }, background: [] };
  function validate(entries, field, min, max = Infinity) {
    if (!Array.isArray(entries) || entries.length < min || entries.length > max) fail('invalid', { field, reason: 'length' });
    const stations = library.list().stations;
    const seen = new Set();
    return entries.map(entry => {
      const station = stations.find(item => item.id === entry?.station);
      const pair = JSON.stringify([entry?.station, entry?.model]);
      if (station?.status !== 'ok' || typeof entry?.model !== 'string' || !entry.model.trim()
          || (station.models.length && !station.models.includes(entry.model)) || seen.has(pair)) {
        fail('invalid', { field, reason: 'entry' });
      }
      seen.add(pair);
      return { station: entry.station, model: entry.model };
    });
  }
  return {
    get: () => structuredClone(state),
    set({ expectedRevision, main, group, background }) {
      if (expectedRevision !== state.revision) fail('conflict');
      const nextMain = validate(main, 'main', 1, 8);
      if (!group || !Array.isArray(group.fallback) || !Object.hasOwn(group, 'primary')
          || !Number.isSafeInteger(group.slowTimeoutMs) || group.slowTimeoutMs < 1) {
        fail('invalid', { field: 'group', reason: 'shape' });
      }
      const groupEntries = validate(group.primary === null ? group.fallback : [group.primary, ...group.fallback], 'group', 0);
      const nextGroup = { primary: group.primary === null ? null : groupEntries.shift(),
        fallback: groupEntries, slowTimeoutMs: group.slowTimeoutMs };
      const nextBackground = validate(background, 'background', 0);
      state = { revision: state.revision + 1, main: nextMain, group: nextGroup, background: nextBackground };
      return { revision: state.revision };
    },
    usedBy(id) {
      const { main, group, background } = state;
      return Object.entries({ main, group: [group.primary, ...group.fallback], background })
        .filter(([, entries]) => entries.some(entry => entry?.station === id)).map(([chain]) => chain);
    },
  };
}

module.exports = { createStationLibrary, createChainSettings };

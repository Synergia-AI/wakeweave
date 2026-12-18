// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { normalizeBaseUrl } = require('./address.js');
const { builtinStationIds, builtinViews } = require('./builtin.js');
const { defaultVerifier } = require('./default-verifier.js');
const { stationId } = require('./station-id.js');
const { checkedVerification, keepsSecret, stationView } = require('./station-view.js');
const { createStationStore } = require('./store.js');

function invalid(field, reason) {
  return Object.assign(new Error(reason), { code: 'invalid', field, reason });
}

function string(value, field) {
  if (typeof value !== 'string' || !value.trim() || /[\r\n\0]/.test(value)) {
    throw invalid(field, '需要非空的单行文字。');
  }
  return value.trim();
}

function connection(input, previous = {}) {
  const label = string(input.label ?? previous.label, 'label');
  const baseUrl = normalizeBaseUrl(string(input.baseUrl ?? previous.baseUrl, 'baseUrl'));
  if (!baseUrl) throw invalid('baseUrl', '需要无用户信息、查询参数或片段的 HTTP(S) 地址。');
  const prior = normalizeBaseUrl(previous.baseUrl);
  const sameOrigin = prior && new URL(prior).origin === new URL(baseUrl).origin;
  if (previous.baseUrl && !sameOrigin && input.apiKey == null) {
    throw invalid('apiKey', '更换线路来源时需要重新填写密钥。');
  }
  const apiKey = string(input.apiKey ?? previous.apiKey, 'apiKey');
  const probeModel = input.probeModel === undefined ? undefined : string(input.probeModel, 'probeModel');
  for (const [field, value] of Object.entries({ label, baseUrl, probeModel })) {
    if (value && !keepsSecret(value, apiKey)) throw invalid(field, '此字段不能含密钥。');
  }
  return { label, baseUrl, apiKey, probeModel };
}

function keyFor(keys, id) {
  return Object.hasOwn(keys, id) ? keys[id] : undefined;
}

function createStationLibrary({ root, verifier = defaultVerifier, now = () => new Date() }) {
  const store = createStationStore(root);

  function find(before, id) {
    const station = before.catalog.stations.find((entry) => entry.id === id);
    if (station) return station;
    if (builtinStationIds().has(id)) throw invalid('id', '内置站只读。');
    throw Object.assign(new Error('找不到线路库站点。'), { code: 'not_found' });
  }

  async function verifyConnection({ label, ...input }) {
    let result;
    try {
      result = await verifier.verify({ ...input, signal: undefined });
    } catch {
      result = { ok: false, error: { kind: 'network' } };
    }
    return checkedVerification(result ?? {}, input.apiKey, now().toISOString());
  }

  function publish(before, station, apiKey, changeKey = false, invalidate) {
    const { stations } = before.catalog;
    const updated = stations.some(({ id }) => id === station.id)
      ? stations.map((entry) => entry.id === station.id ? station : entry)
      : [...stations, station];
    store.write(before, updated, changeKey ? { ...before.keys, [station.id]: apiKey } : before.keys, { invalidate });
    const view = stationView(station, apiKey);
    return { station: view, verification: view.verification };
  }

  function publishVerification(before, station, values, verification) {
    if (!verification.ok) {
      const { station: view } = publish(before, { ...station, lastVerification: verification }, values.apiKey);
      return { station: view, verification };
    }
    const updated = { ...station, label: values.label, models: verification.models, verification };
    delete updated.lastVerification;
    return publish(before, updated, values.apiKey);
  }

  return {
    list() {
      const { catalog, keys } = store.read();
      return {
        revision: catalog.revision,
        stations: [...builtinViews(root), ...catalog.stations.map((station) => stationView(station, keyFor(keys, station.id)))],
      };
    },
    async add(input) {
      const apiStyle = input?.apiStyle ?? 'openai-chat';
      if (apiStyle !== 'openai-chat') throw invalid('apiStyle', '当前支持 openai-chat。');
      const values = connection(input || {});
      const before = store.read();
      const reserved = builtinStationIds();
      for (const { id } of before.catalog.stations) reserved.add(id);
      const id = stationId(values.label, reserved);
      if (!keepsSecret(id, values.apiKey)) throw invalid('label', '此名称生成的站键包含密钥。');
      const verification = await verifyConnection({ ...values, apiStyle });
      return publish(before, {
        id, label: values.label, baseUrl: values.baseUrl, apiStyle, models: verification.models, verification,
      }, values.apiKey, true);
    },
    async update(id, patch) {
      const before = store.read();
      const station = find(before, id);
      const oldKey = keyFor(before.keys, id);
      const values = connection(patch || {}, { ...station, apiKey: oldKey });
      if (!keepsSecret(id, values.apiKey)) throw invalid('apiKey', '密钥不能出现在站键中。');
      const changeKey = values.apiKey !== oldKey;
      const changeAddress = values.baseUrl !== station.baseUrl;
      if (changeKey || changeAddress) {
        const verification = await verifyConnection({ ...values, apiStyle: station.apiStyle });
        if (!verification.ok) {
          return { station: stationView(station, oldKey), verification };
        }
        const updated = {
          ...station, label: values.label, baseUrl: values.baseUrl, models: verification.models, verification,
        };
        delete updated.lastVerification;
        return publish(before, updated, values.apiKey, changeKey, station.verification ? id : undefined);
      }
      if (values.probeModel !== undefined) {
        const verification = await verifyConnection({ ...values, apiStyle: station.apiStyle });
        return publishVerification(before, station, values, verification);
      }
      return publish(before, { ...station, label: values.label }, values.apiKey);
    },
    async verify(id, { probeModel } = {}) {
      const before = store.read();
      const station = find(before, id);
      const values = connection({ probeModel }, { ...station, apiKey: keyFor(before.keys, id) });
      const verification = await verifyConnection({ ...values, apiStyle: station.apiStyle });
      return publishVerification(before, station, values, verification);
    },
    remove(id, { usedBy = [] } = {}) {
      const before = store.read();
      const station = find(before, id);
      if (usedBy.length) throw Object.assign(new Error('站点仍在链中使用。'), { code: 'in_use', usedBy: [...usedBy] });
      const keys = { ...before.keys };
      delete keys[id];
      store.write(before, before.catalog.stations.filter((entry) => entry.id !== id), keys,
        { invalidate: station.verification?.ok ? id : undefined });
    },
  };
}

module.exports = { createStationLibrary };

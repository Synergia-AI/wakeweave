// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { ConsoleError, invalid } = require('./errors.cjs');

const stationPatchFields = new Set(['label', 'baseUrl', 'apiKey', 'probeModel']);
const stationFields = new Set([...stationPatchFields, 'apiStyle']);
const chainFields = new Set(['expectedRevision', 'main', 'group', 'background']);
const chainNames = new Set(['main', 'group', 'background']);

function input(body, fields) {
  return Object.fromEntries(Object.entries(body).filter(([key]) => fields.has(key)));
}

function verificationView(value) {
  if (value === null) return null;
  const { ok, method, models, at, error, needsProbeModel } = value;
  return { ok, method, models, at, error: error && { kind: error.kind,
    ...(typeof error.status === 'number' && { status: error.status }) },
  ...(needsProbeModel === true && { needsProbeModel: true }) };
}

function stationView({ id, label, baseUrl, apiStyle, source, keyHint, models, status, verification, lastVerification }) {
  return { id, label, baseUrl, apiStyle, source, keyHint, models, status, verification: verificationView(verification),
    ...(lastVerification && { lastVerification: verificationView(lastVerification) }) };
}

function translated(error) {
  if (['not_found', 'conflict', 'forbidden', 'verify_failed'].includes(error?.code)) {
    return new ConsoleError(error.code);
  }
  if (error?.code === 'in_use') {
    const usedBy = Array.isArray(error.usedBy) ? error.usedBy.filter(name => chainNames.has(name)) : [];
    return new ConsoleError('in_use', { details: { usedBy } });
  }
  if (error?.code === 'invalid') {
    const field = error.field;
    return invalid(stationFields.has(field) || chainFields.has(field)
      || (typeof field === 'string' && /^(main|group|background)(?:\.(?:primary|fallback|slowTimeoutMs|station|model)|\[\d+\])*$/u.test(field))
      ? field : undefined);
  }
  return error;
}

async function call(operation) {
  try {
    const result = await operation();
    if (result?.verification?.error?.kind === 'needs_probe_model') {
      throw new ConsoleError('verify_failed', { details: { needsProbeModel: true } });
    }
    return result;
  } catch (error) {
    if (error instanceof ConsoleError) throw error;
    throw translated(error);
  }
}

function stationResult(operation) {
  return call(async () => {
    const { station, verification } = await operation();
    return { station: stationView(station), verification: verificationView(verification) };
  });
}

function createRoutingPorts({ stations, chains }) {
  return {
    stations: {
      list() {
        const { revision, stations: views } = stations.list();
        return { revision, stations: views.map(stationView) };
      },
      add: body => stationResult(() => stations.add(input(body, stationFields))),
      update: (id, body) => stationResult(() => stations.update(id, input(body, stationPatchFields))),
      verify: (id, { probeModel }) => stationResult(() => stations.verify(id, { probeModel })),
      remove: id => call(async () => {
        const usedBy = await chains.usedBy(id);
        await stations.remove(id, { usedBy });
        return {};
      }),
    },
    chains: {
      get: () => call(() => chains.get()),
      set: body => call(() => chains.set(input(body, chainFields))),
    },
  };
}

module.exports = { createRoutingPorts };

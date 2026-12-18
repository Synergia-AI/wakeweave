// SPDX-License-Identifier: AGPL-3.0-only
const emptyEntry = () => ({ station: '', model: '' });

export function chainDraft(source) {
  return {
    revision: source.revision,
    main: source.main.map(entry => ({ ...entry })),
    primary: source.group.primary ? [{ ...source.group.primary }] : [],
    fallback: source.group.fallback.map(entry => ({ ...entry })),
    background: source.background.map(entry => ({ ...entry })),
    slowTimeoutMs: source.group.slowTimeoutMs,
  };
}

export function availableStations(stations) {
  return stations.filter(station => station.status === 'ok');
}

export function stationModels(stations, id) {
  return availableStations(stations).find(station => station.id === id)?.models ?? [];
}

export function editTiers(entries, { type, index, value }) {
  if (type === 'add') return [...entries, emptyEntry()];
  if (index < 0 || index >= entries.length) return entries;
  const next = [...entries];
  if (type === 'remove') next.splice(index, 1);
  if (type === 'station') next[index] = { station: value, model: '' };
  if (type === 'model') next[index] = { ...next[index], model: value };
  if (type === 'up' || type === 'down') {
    const target = index + (type === 'up' ? -1 : 1);
    if (target < 0 || target >= next.length) return entries;
    [next[index], next[target]] = [next[target], next[index]];
  }
  return next;
}

export function chainPayload(draft) {
  const entry = ({ station, model }) => ({ station, model });
  return {
    expectedRevision: draft.revision,
    main: draft.main.map(entry),
    group: {
      primary: draft.primary.length ? entry(draft.primary[0]) : null,
      fallback: draft.fallback.map(entry),
      slowTimeoutMs: Number(draft.slowTimeoutMs),
    },
    background: draft.background.map(entry),
  };
}

export function validateChains(draft, stations) {
  if (draft.main.length < 1 || draft.main.length > 8) return 'chain.mainCount';
  const timeout = Number(draft.slowTimeoutMs);
  if (!Number.isSafeInteger(timeout) || timeout < 1) return 'chain.invalidTimeout';
  for (const entries of [draft.main, [...draft.primary, ...draft.fallback], draft.background]) {
    const seen = new Set();
    for (const entry of entries) {
      if (!entry.model || !stationModels(stations, entry.station).includes(entry.model)) return 'chain.invalidEntry';
      const identity = JSON.stringify([entry.station, entry.model]);
      if (seen.has(identity)) return 'chain.duplicateEntry';
      seen.add(identity);
    }
  }
  return null;
}

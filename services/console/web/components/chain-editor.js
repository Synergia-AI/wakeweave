// SPDX-License-Identifier: AGPL-3.0-only
import { availableStations, editTiers, stationModels } from '../state/chains.js';
import { button, field, node, select } from './ui.js';

export function chainEditor({ t, title, stations, getEntries, setEntries, max = Infinity, showTitle = true }) {
  const list = node('ol', { class: 'tier-list' });
  const usable = availableStations(stations);
  const add = button(t('chain.add'), () => edit({ type: 'add' }, 'station'));
  const labels = { up: 'chain.up', down: 'chain.down', remove: 'action.delete' };

  function edit(action, focus) {
    const before = getEntries();
    const next = editTiers(before, action);
    setEntries(next);
    render();
    const index = action.type === 'up' ? action.index - 1
      : action.type === 'down' ? action.index + 1
        : action.type === 'add' ? next.length - 1 : Math.min(action.index, next.length - 1);
    const row = list.children[index];
    const target = row?.querySelector(`[data-control="${focus}"]:not(:disabled)`);
    (target ?? row?.querySelector('[data-control="station"]') ?? add).focus();
  }

  function tier(entry, index, count) {
    const stationsOptions = [['', t('chain.chooseStation')], ...usable.map(station => [station.id, station.label])];
    const models = stationModels(stations, entry.station);
    const modelOptions = [['', t('chain.chooseModel')], ...models.map(model => [model, model])];
    const station = select(stationsOptions, entry.station, { 'data-control': 'station' });
    const model = select(modelOptions, entry.model, { disabled: !models.length, 'data-control': 'model' });
    station.addEventListener('change', () => edit({ type: 'station', index, value: station.value }, 'station'));
    model.addEventListener('change', () => {
      setEntries(editTiers(getEntries(), { type: 'model', index, value: model.value }));
    });
    const titleText = max === 1 ? title : t('chain.tier', { number: index + 1 });
    const actions = (max === 1 ? ['remove'] : ['up', 'down', 'remove']).map(type =>
      button(t(labels[type]), () => edit({ type, index }, type), {
        disabled: (type === 'up' && index === 0) || (type === 'down' && index === count - 1),
        'data-control': type,
        'aria-label': t('chain.tierAction', { tier: titleText, action: t(labels[type]) }),
      }));
    const unavailable = entry.station && (!station.value || (entry.model && !model.value));
    return node('li', {}, node('fieldset', { class: 'stack' }, node('legend', {}, titleText),
      unavailable ? node('p', { class: 'muted' }, t('chain.unavailable')) : null,
      node('div', { class: 'fields' }, field(t('chain.station'), station), field(t('chain.model'), model)),
      node('div', { class: 'row' }, ...actions)));
  }

  function render() {
    const entries = getEntries();
    add.disabled = entries.length >= max || !usable.length;
    list.replaceChildren(...entries.map((entry, index) => tier(entry, index, entries.length)));
    list.hidden = entries.length === 0;
  }

  render();
  return node('div', { class: 'stack' }, showTitle ? node('h3', {}, title) : null,
    list, node('div', { class: 'row' }, add));
}

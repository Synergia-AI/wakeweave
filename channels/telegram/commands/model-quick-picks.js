// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

function normalizeModelQuickPicks(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const picks = [];
  for (const item of value) {
    const key = String(item?.key || '').trim();
    const label = String(item?.label || '').trim();
    const station = String(item?.station || '').trim().toLowerCase();
    const model = String(item?.model || '').trim();
    const target = item?.target === 'group' ? 'group' : 'main';
    if (!/^[a-z0-9_-]{1,24}$/.test(key) || seen.has(key) || !label || !station || !model) continue;
    seen.add(key);
    picks.push({ key, label, station, model, target });
  }
  return picks;
}

function buildModelQuickPickRows(picks, target) {
  return picks
    .filter((pick) => pick.target === target)
    .map((pick) => ([{
      text: pick.label.slice(0, 60),
      callback_data: `sm|quick|${pick.key}`,
    }]));
}

function findModelQuickPick(picks, key) {
  return picks.find((pick) => pick.key === key) || null;
}

module.exports = { normalizeModelQuickPicks, buildModelQuickPickRows, findModelQuickPick };

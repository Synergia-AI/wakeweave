// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { eventFields, eventKey, roundEvent, roundIdOf } = require('./event.js');

async function eachRecord(file, visit) {
  const input = fs.createReadStream(file, { encoding: 'utf8' });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      let row;
      try { row = JSON.parse(line); } catch (_) { continue; }
      if (row && typeof row === 'object') visit(row);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function latestSwitch(file) {
  let contents;
  try { contents = await fs.promises.readFile(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const row = JSON.parse(contents)?.lastSwitch;
  if (!row || typeof row !== 'object') return null;
  if (!row.to && !row.from && !(row.at != null && typeof row.ok === 'boolean')) return null;
  return {
    at: row.at, kind: 'account_switch', from: row.from, to: row.to, reason: row.reason,
    outcome: typeof row.ok === 'boolean' ? (row.ok ? 'ok' : 'failed') : undefined,
  };
}

function timelineFallback(row, sidecars) {
  if (row.type !== 'provider-attempt-timeline' || !Array.isArray(row.notes) || !Array.isArray(row.attempts)) return null;
  const note = row.notes.findLast((item) => item?.kind === 'agy-main' && item.outcome === 'fallback'
    && Number.isInteger(item.afterSequence) && item.afterSequence >= 0
    && row.attempts.some((attempt) => Number.isInteger(attempt?.sequence)
      && attempt.sequence > item.afterSequence && attempt.station !== 'agy'));
  if (!note) return null;
  const causalIds = row.scene?.causalIds;
  const causalKey = Array.isArray(causalIds) && causalIds.length && causalIds.every((id) => typeof id === 'string')
    ? [...new Set(causalIds)].sort().join('|') : null;
  const loggedAt = Date.parse(row.at);
  const startedAt = Number.isFinite(row.totalElapsedMs) && row.totalElapsedMs >= 0 ? loggedAt - row.totalElapsedMs : NaN;
  // 两份日志若能通过轮次因果键与时间范围核对，只采用回合账中的一条。
  if (causalKey && sidecars.get(causalKey)?.some((at) => at >= startedAt && at <= loggedAt)) return null;
  const zone = row.scene?.trustZone;
  const lane = row.scene?.heartbeat === true ? 'heartbeat'
    : zone === 'family_group' || zone === 'external_group' ? 'group'
      : zone === 'dm' || zone === 'terminal' ? 'dm' : undefined;
  const at = Number.isFinite(note.offsetMs) && note.offsetMs >= 0 && note.offsetMs <= row.totalElapsedMs
    ? startedAt + note.offsetMs : row.at;
  return { at, kind: 'round_fallback', lane, from: 'agy', to: 'api',
    reason: note.reason, outcome: 'routed', roundId: roundIdOf({ causalKey, at }) };
}

async function collectBackfill(dir) {
  const events = [];
  const sidecars = new Map();
  await eachRecord(path.join(dir, '.agy-rounds.jsonl'), (row) => {
    if (row.v !== 1) return;
    const event = roundEvent(row);
    if (!event) return;
    events.push(event);
    if (!row.causalKey) return;
    if (!sidecars.has(row.causalKey)) sidecars.set(row.causalKey, []);
    sidecars.get(row.causalKey).push(Date.parse(row.at));
  });
  await eachRecord(path.join(dir, '.provider-timeline.jsonl'), (row) => {
    const event = timelineFallback(row, sidecars);
    if (event) events.push(event);
  });
  const account = await latestSwitch(path.join(dir, '.agy-account-pool.json'));
  if (account) events.push(account);
  const unique = new Map();
  for (const event of events) {
    const fields = eventFields(event, 'backfill');
    const key = eventKey(fields);
    if (!unique.has(key)) unique.set(key, fields);
  }
  return [...unique.values()];
}

module.exports = { collectBackfill };

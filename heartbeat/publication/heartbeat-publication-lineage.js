// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const fs = require('node:fs');
const { createJsonlLines } = require('./heartbeat-jsonl-lines');
const { createHash } = require('node:crypto');
const { deferredCurrent } = require('./heartbeat-deferred');

// Read on explicit cold-migration inspection, not on admission/ordinary asks.
// Current causal caches exclude rewinds; only the complete original can count
// prior versions. This result describes this source, not a Telegram receipt.
async function inspectForegroundLineage(file, plan) {
  const current = deferredCurrent({ ...plan, publicationDeferred: true });
  const ids = [...new Set(plan.causalIds)], wanted = new Set(ids);
  const counts = new Map(ids.map(id => [id, 0]));
  let matched = null, prior = false, fd;
  const unavailable = () => ({ status: 'unavailable', code: 'publication_lineage_unavailable' });
  try {
    fd = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const start = await fd.stat();
    if (!start.isFile()) return unavailable();
    const digest = createHash('sha256'), buffer = Buffer.allocUnsafe(65536);
    let position = 0;
    function observe(record, historical = false) {
      if (record.causalIds !== undefined && (!Array.isArray(record.causalIds)
          || record.causalIds.some(id => typeof id !== 'string' || !id))) throw new Error('invalid causal ids');
      const causalIds = [...new Set(record.causalIds || [])];
      if (record.publication && !causalIds.length) throw new Error('unbound publication');
      if (!causalIds.some(id => wanted.has(id))) return;
      for (const id of causalIds) if (wanted.has(id)) counts.set(id, counts.get(id) + 1);
      if (historical || causalIds.length !== ids.length || causalIds.some(id => !wanted.has(id))) prior = true;
      if (record.publication?.turnId === plan.turnId
          && JSON.stringify(record.publication.intents) === JSON.stringify(plan.frozenIntents)) matched = record;
    }
    const lines = createJsonlLines(record => {
      if (!record || typeof record !== 'object' || Array.isArray(record) || typeof record.type !== 'string') throw new Error('invalid record');
      if (record.type === 'bootstrap') {
        if (!Array.isArray(record.rounds)) throw new Error('invalid bootstrap');
        for (const round of record.rounds) {
          if (!round || typeof round !== 'object' || Array.isArray(round)) throw new Error('invalid round');
          observe(round, true);
        }
      } else if (record.type === 'turn' || record.type === 'turn_correction') {
        observe(record, record.type === 'turn_correction');
      } else if (record.type === 'turn_rewind') {
        // Even a rewind whose original is unavailable is not absence evidence.
        observe(record, true);
      } else if (record.publication) throw new Error('unknown publication record');
    });
    while (position < start.size) {
      const { bytesRead: count } = await fd.read(buffer, 0, Math.min(buffer.length, start.size - position), position);
      if (!count) return unavailable();
      const chunk = buffer.subarray(0, count); digest.update(chunk); position += count;
      lines.push(chunk);
    }
    lines.finish();
    const end = await fd.stat();
    // Closing an async handle yields too. Verify the named source after close,
    // not before an await that could let another history append take place.
    await fd.close(); fd = undefined;
    const named = await fs.promises.lstat(file);
    if (!named.isFile() || [end, named].some(stat => stat.dev !== start.dev || stat.ino !== start.ino || stat.size !== start.size
        || stat.mtimeMs !== start.mtimeMs || stat.ctimeMs !== start.ctimeMs)) return unavailable();
    if (!matched || ids.some(id => !counts.get(id))) return { status: 'mismatch', code: 'publication_lineage_history_mismatch' };
    const first = !prior && ids.every(id => counts.get(id) === 1) && matched.type === 'turn';
    return { status: first ? 'first_record' : 'prior_record', turnId: plan.turnId,
      currentEffectId: current.effectId, contentHash: current.contentHash,
      causalIds: [...ids], occurrences: Object.fromEntries(counts),
      source: { bytes: start.size, sha256: digest.digest('hex') } };
  } catch (_) { return unavailable(); }
  finally {
    if (fd !== undefined) {
      try { await fd.close(); } catch (_) { return unavailable(); }
    }
  }
}
module.exports = { inspectForegroundLineage };

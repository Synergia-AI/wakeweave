// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const fs = require('node:fs');
const { createJsonlLines } = require('./heartbeat-jsonl-lines');
const { createHash } = require('node:crypto');
// Process-local parsed prefix only; never a replacement for reading original bytes.
const parsedPrefixes = new WeakMap();

async function recoverUnpublishedDrafts(file, publication, clock = Date.now, isActive = () => true) {
  let fd;
  try {
    fd = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const start = await fd.stat();
    if (!start.isFile()) throw new Error('source invalid');
    let drafts = new Map(), hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(65536), cached = parsedPrefixes.get(publication);
    let position = 0;
    if (cached?.file === file && cached.size <= start.size) {
      while (position < cached.size) {
        const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, cached.size - position), position);
        if (!bytesRead) throw new Error('source incomplete');
        if (!isActive()) return { status: 'cancelled' };
        hash.update(buffer.subarray(0, bytesRead)); position += bytesRead;
      }
      if (hash.copy().digest('hex') === cached.hash) {
        drafts = new Map(cached.drafts);
        // Target/text/artifact/dependency checks may change independently of the source.
        for (const payload of drafts.values()) {
          if (JSON.stringify(publication.plan(payload.turnId, payload.drafts)) !== JSON.stringify(payload.drafts)) throw new Error('draft identity mismatch');
        }
      } else { position = 0; hash = createHash('sha256'); }
    }
    function observe(record) {
      const plan = record.publication;
      if (!plan?.unpublishedDrafts) return;
      const causalIds = record.causalIds;
      if (!Array.isArray(causalIds) || !causalIds.length || causalIds.some(id => typeof id !== 'string' || !id)
          || plan.version !== 1 || !Array.isArray(plan.intents) || plan.intents.length
          || plan.unpublishedDrafts.reason !== 'current_reply_missing'
          || !Array.isArray(plan.unpublishedDrafts.drafts) || !plan.unpublishedDrafts.drafts.length) throw new Error('draft invalid');
      const turnId = `foreground:${createHash('sha256').update(JSON.stringify(causalIds)).digest('hex')}`;
      if (plan.turnId !== turnId) throw new Error('draft causal mismatch');
      const checked = publication.plan(turnId, plan.unpublishedDrafts.drafts);
      if (JSON.stringify(checked) !== JSON.stringify(plan.unpublishedDrafts.drafts)) throw new Error('draft identity mismatch');
      const payload = { turnId, reason: 'current_reply_missing', drafts: checked };
      if (drafts.has(turnId) && JSON.stringify(drafts.get(turnId)) !== JSON.stringify(payload)) throw new Error('draft conflict');
      drafts.set(turnId, payload);
    }
    const lines = createJsonlLines(record => {
      if (!record || typeof record !== 'object' || Array.isArray(record) || typeof record.type !== 'string') throw new Error('source invalid');
      if (record.type === 'bootstrap') {
        if (!Array.isArray(record.rounds)) throw new Error('source invalid');
        for (const round of record.rounds) observe(round);
      } else if (['turn', 'turn_correction'].includes(record.type)) observe(record);
      else if (record.publication?.unpublishedDrafts) throw new Error('source invalid');
    });
    while (position < start.size) {
      const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, start.size - position), position);
      if (!bytesRead) throw new Error('source incomplete');
      if (!isActive()) return { status: 'cancelled' };
      position += bytesRead;
      hash.update(buffer.subarray(0, bytesRead));
      lines.push(buffer.subarray(0, bytesRead));
    }
    lines.finish();
    // Fully parsed, newline-complete prefix; a retry must independently hash it again.
    parsedPrefixes.set(publication, { file, size: start.size, hash: hash.digest('hex'), drafts });
    const end = await fd.stat(); await fd.close(); fd = undefined;
    const named = await fs.promises.lstat(file);
    if (!named.isFile() || [end, named].some(s => s.dev !== start.dev || s.ino !== start.ino || s.size !== start.size
        || s.mtimeMs !== start.mtimeMs || s.ctimeMs !== start.ctimeMs)) throw new Error('source changed');
    if (!isActive()) return { status: 'cancelled' };
    // Entire source validates before any projection write. No model/tools/send.
    for (const payload of drafts.values()) {
      if (!isActive()) return { status: 'cancelled' };
      publication.store.append('foreground_unpublished_drafts', payload,
        { id: `${payload.turnId}:unpublished-drafts`, at: clock() });
      // Keep each durable append atomic, but let ingress/foreground work run
      // between records during a large cold rebuild. Stable IDs resume safely.
      await new Promise(resolve => setImmediate(resolve));
    }
    if (!isActive()) return { status: 'cancelled' };
    return { status: 'reconciled', drafts: drafts.size };
  } catch (_) { return { status: 'unavailable', code: 'foreground_draft_recovery_unavailable' }; }
  finally { if (fd) { try { await fd.close(); } catch (_) {} } }
}
module.exports = { recoverUnpublishedDrafts };

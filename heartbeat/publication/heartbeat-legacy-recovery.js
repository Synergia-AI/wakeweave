// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const fs = require('node:fs'), path = require('node:path');
const { HeartbeatStore } = require('../core/heartbeat-store');
const attempted = new WeakMap();
function stamp(file, directory = false) {
  const s = fs.lstatSync(file, { bigint: true });
  if (s.isSymbolicLink() || (directory ? !s.isDirectory() : !s.isFile())) throw new Error('publication_legacy_source_invalid');
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].map(String);
}
function fingerprint(directory) {
  const root = stamp(directory, true);
  const files = fs.readdirSync(directory).filter(name => /^events\.\d{6}\.jsonl$/.test(name)).sort();
  if (!files.length) throw new Error('publication_legacy_snapshot_missing');
  return JSON.stringify([root, files.map(name => [name, stamp(path.join(directory, name))])]);
}
// Host-only fixed source. Never use entries() from the failed cached writer.
// Re-read once per changed source, not the whole archive on every foreground turn.
function recoverPublicationLegacy(store, directory) {
  if (!store.inbox.heartbeatPublicationLegacyPending) return { status: 'resolved' };
  if (!store.available) throw new Error('heartbeat_journal_requires_reopen');
  let before, originals;
  try {
    before = fingerprint(directory);
    if (attempted.get(store.inbox) === before) return { status: 'pending' };
    originals = new HeartbeatStore({ directory, readOnly: true }).entries();
    if (fingerprint(directory) !== before) throw new Error('publication_legacy_source_changed');
  } catch (error) {
    if (before) attempted.set(store.inbox, before);
    return { status: 'pending', code: error.message };
  }
  // No asynchronous gap between final named-source check and the atomic commit.
  try { store.reconcileLegacy(originals); }
  catch (error) {
    if (!store.available) throw error; // Uncertain native writes require cold reopen.
    attempted.set(store.inbox, before);
    return { status: 'pending', code: error.message };
  }
  return { status: 'resolved' };
}
module.exports = { recoverPublicationLegacy };

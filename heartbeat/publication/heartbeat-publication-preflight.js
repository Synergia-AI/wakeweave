// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { InboxPublicationStore } = require('./heartbeat-inbox-publication');
const { stablePlan } = require('./heartbeat-publication-origin');

// This is host-side receipt preparation, not a new sender or a model tool.
async function prepareForegroundPublicationStore({ inbox, legacyStore, plan, request, legacyDirectory = null }) {
  let store;
  try { store = new InboxPublicationStore({ inbox, legacyStore }); }
  catch (error) { if (error.message !== 'heartbeat_publication_migration_unavailable') throw error; }
  if (store && inbox.heartbeatPublicationLegacyPending && legacyDirectory) {
    require('./heartbeat-legacy-recovery').recoverPublicationLegacy(store, legacyDirectory);
  }
  if (store && !inbox.heartbeatPublicationLegacyPending) return store;
  const frozen = stablePlan(plan), origin = inbox.heartbeatPublicationOrigins.get(frozen.turnId);
  if (inbox.heartbeatPublicationOriginUnavailable || !origin || JSON.stringify(origin.plan) !== JSON.stringify(frozen)) {
    throw new Error('publication_adoption_origin_unavailable');
  }
  const prior = store?.get(`${frozen.turnId}:native-adopted`);
  if (prior) {
    if (JSON.stringify(prior.payload.plan) !== JSON.stringify(frozen) || prior.payload.originHash !== origin.hash) {
      throw new Error('publication_adoption_conflict');
    }
    return store; // Preserve original ACK/unknown without rescanning or retrying.
  }
  const proof = await request('heartbeat_foreground_lineage', { plan: frozen });
  if (!store) store = new InboxPublicationStore({ inbox, legacyStore, adoption: { plan: frozen, proof } });
  // Another foreground preparation may initialize the same inbox during RPC.
  // Constructor success then does not mean this particular plan was adopted.
  if (inbox.heartbeatPublicationLegacyPending) store.adoptForeground(frozen, proof);
  return store;
}
module.exports = { prepareForegroundPublicationStore };

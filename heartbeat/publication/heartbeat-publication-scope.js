// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { stablePlan } = require('./heartbeat-publication-origin');
function validateAdoption(inbox, plan, proof) {
  const frozen = stablePlan(plan), origin = inbox.heartbeatPublicationOrigins.get(frozen.turnId);
  if (inbox.heartbeatPublicationOriginUnavailable || !origin || JSON.stringify(origin.plan) !== JSON.stringify(frozen)) {
    throw new Error('publication_adoption_origin_unavailable');
  }
  const current = frozen.frozenIntents.find(effect => effect.current);
  if (proof?.status !== 'first_record' || proof.turnId !== frozen.turnId
      || proof.currentEffectId !== frozen.currentEffectId || proof.contentHash !== current.contentHash
      || JSON.stringify(proof.causalIds) !== JSON.stringify([...new Set(frozen.causalIds)])
      || !proof.occurrences || Object.keys(proof.occurrences).length !== new Set(frozen.causalIds).size
      || frozen.causalIds.some(id => proof.occurrences[id] !== 1)
      || !Number.isSafeInteger(proof.source?.bytes) || proof.source.bytes <= 0
      || !/^[a-f0-9]{64}$/.test(proof.source?.sha256 || '')) throw new Error('publication_adoption_lineage_unavailable');
  return { plan: frozen, originHash: origin.hash, proof: structuredClone(proof) };
}
function validateAdoptedRecord(record, origins) {
  const payload = record.payload;
  const accepted = validateAdoption({ heartbeatPublicationOrigins: origins }, payload.plan, payload.proof);
  if (payload.originHash !== accepted.originHash || JSON.stringify(payload) !== JSON.stringify(accepted)
      || record.id !== `${accepted.plan.turnId}:native-adopted`) throw new Error('publication_adoption_invalid');
}
module.exports = { validateAdoption, validateAdoptedRecord };

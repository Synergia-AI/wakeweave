// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { normalizeMemoryPolicy } = require('../../core/config/memory-policy.js');
const { stableHash } = require('./semantic-memory-pipeline.js');

const { atomicWriteJson } = require('./semantic-memory-store.js');
const { senderIdFromMessage } = require('./semantic-memory-entities.js');
const { unique } = require('./semantic-projection-readout.js');

function baseEntitiesFromPolicy(memoryPolicy = {}) {
  const policy = normalizeMemoryPolicy(memoryPolicy);
  return [
    {
      entityId: policy.owner.entityId,
      canonicalDisplayName: policy.owner.displayName,
      type: 'person',
    },
    {
      entityId: policy.agent.entityId,
      canonicalDisplayName: policy.agent.displayName,
      type: 'ai',
    },
  ];
}

const BASE_ENTITIES = Object.freeze(baseEntitiesFromPolicy());

function activeEntityRegistry(entities) {
  return (entities || []).filter((entity) => !entity?.canonicalEntityId);
}

function dynamicEntityId(message, entityResolver = null) {
  const canonical = entityResolver?.canonicalEntityIdForMessage(message);
  if (canonical) return canonical;
  if (message.senderId) return `telegram-user:${String(message.senderId)}`;
  return `source-actor:${stableHash({
    name: message.senderDisplayName || message.senderName || 'unknown',
    channel: message.channel || 'unknown',
  }, 20)}`;
}

function registerSourceEntities(rawMessages, store, resolver, clock) {
  return store.withLock(() => {
    const current = store.entities();
    const byId = new Map(
      (current.entities || []).map((entity) => [String(entity.entityId), entity]),
    );
    let changed = false;
    for (const [entityId, entity] of byId) {
      const match = entityId.match(/^telegram-user:(\d+)$/);
      const canonicalEntityId = match
        ? resolver.canonicalTelegramEntityId(match[1])
        : null;
      if (!canonicalEntityId) continue;
      const aliases = unique([
        ...(entity.aliasDisplayNames || []),
        entity.canonicalDisplayName,
      ]);
      const next = {
        ...entity,
        canonicalEntityId,
        canonicalDisplayName: resolver.canonicalDisplayName(canonicalEntityId),
        aliasDisplayNames: aliases,
      };
      if (JSON.stringify(next) !== JSON.stringify(entity)) {
        byId.set(entityId, next);
        changed = true;
      }
    }
    for (const message of rawMessages || []) {
      const entityId = dynamicEntityId(message, resolver);
      message.senderEntityId = entityId;
      const senderId = senderIdFromMessage(message);
      const displayName = String(
        message.senderDisplayName || message.senderName || entityId,
      );
      if (byId.has(entityId)) {
        const existing = byId.get(entityId);
        const next = {
          ...existing,
          canonicalDisplayName: resolver.canonicalDisplayName(
            entityId,
            existing.canonicalDisplayName || displayName,
          ),
          sourceIds: unique([
            ...(existing.sourceIds || []),
            ...(senderId ? [`telegram:${senderId}`] : []),
          ]),
          aliasDisplayNames: unique([
            ...(existing.aliasDisplayNames || []),
            ...(displayName && displayName !== resolver.canonicalDisplayName(entityId)
              ? [displayName]
              : []),
          ]),
        };
        if (JSON.stringify(next) !== JSON.stringify(existing)) {
          byId.set(entityId, next);
          changed = true;
        }
        continue;
      }
      byId.set(entityId, {
        entityId,
        canonicalDisplayName: resolver.canonicalDisplayName(entityId, displayName),
        type: message.senderIsBot ? 'ai_or_bot' : 'person_or_account',
        sourceIds: senderId ? [`telegram:${senderId}`] : [],
        aliasDisplayNames: [],
        createdAt: clock(),
      });
      changed = true;
    }
    const next = [...byId.values()];
    if (changed || next.length !== (current.entities || []).length) {
      atomicWriteJson(store.paths.entities, {
        schemaVersion: 1,
        entities: next,
        updatedAt: clock(),
      });
    }
    return next;
  });
}

module.exports = { registerSourceEntities, baseEntitiesFromPolicy, BASE_ENTITIES, activeEntityRegistry, dynamicEntityId };

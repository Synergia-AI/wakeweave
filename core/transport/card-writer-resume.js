// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { createHash } = require('node:crypto');

const scope = new AsyncLocalStorage();

function withCardWriterResume(records, persist, operation, {
  relayOwner, registerRelayDirectory, position, prepare, admit, settlements, settlementEffect,
} = {}) {
  return scope.run({ records, persist, relayOwner, registerRelayDirectory, position, prepare, admit, settlements,
    settlementEffect, occurrences: new Map() }, operation);
}

function cardSettlementEffect() {
  return scope.getStore()?.settlementEffect;
}

function clearCardWriterResume(position) {
  const context = scope.getStore();
  const { records, occurrences } = context;
  for (const key of Object.keys(records)) delete records[key];
  occurrences.clear();
  context.position = position;
}

async function recoverCardWriterResume(records, recover) {
  for (const [key, record] of Object.entries(records)) {
    if (!record?.state) continue;
    const recovered = await recover(record.state, record);
    // 写手匹配完整输入后才保存并领取原回包。未匹配的原件仍在中继目录。
    if (recovered === undefined) delete records[key];
    else record.state = recovered;
  }
}

async function runCardWriter(identity, operation) {
  const context = scope.getStore();
  if (!context) return operation();
  const { records, persist, occurrences } = context;
  const hash = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  const occurrence = occurrences.get(hash) || 0;
  occurrences.set(hash, occurrence + 1);
  const key = `${hash}:${occurrence}`;
  const previous = records[key];
  if (previous?.outcome === 'returned') return previous.value;
  if (previous?.outcome === 'threw') {
    const { message, ...fields } = previous.error;
    throw Object.assign(new Error(message), fields);
  }
  context.admit?.(key);
  const state = context.prepare && previous?.state && previous.position === undefined
    ? await context.prepare(previous.state) : previous?.state;
  const ticket = {
    state,
    settlement: context.settlements?.[key],
    relayOwner: context.relayOwner,
    registerRelayDirectory: context.registerRelayDirectory,
    save(state, durable = false) {
      records[key] = { state, position: context.position };
      if (durable) persist();
    },
  };
  try {
    const value = await operation(ticket);
    records[key] = { outcome: 'returned', value, position: context.position };
    return value;
  } catch (error) {
    if (error instanceof Error && error.code !== 'HELPER_QUOTA_WAIT') {
      const { name, message, code, status, retryAt } = error;
      records[key] = { outcome: 'threw', error: { name, message, code, status, retryAt }, position: context.position };
    }
    throw error;
  }
}

module.exports = { withCardWriterResume, clearCardWriterResume, recoverCardWriterResume, runCardWriter, cardSettlementEffect };

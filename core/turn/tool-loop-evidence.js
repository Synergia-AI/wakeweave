// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { createHash } = require('node:crypto');

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => (
      `${JSON.stringify(key)}:${canonicalJson(value[key])}`
    )).join(',')}}`;
  }
  return JSON.stringify(value);
}

function toolCallMetadata(call) {
  const name = String(call?.function?.name || 'unknown');
  const rawArguments = String(call?.function?.arguments || '{}');
  let canonicalArguments = rawArguments;
  try {
    canonicalArguments = canonicalJson(JSON.parse(rawArguments));
  } catch (_) { /* invalid JSON is still fingerprinted without logging it */ }
  const argumentsHash = createHash('sha256').update(canonicalArguments).digest('hex').slice(0, 16);
  return {
    name,
    argumentsHash,
    fingerprint: `${name}:${argumentsHash}`,
  };
}

function toolLoopCausalHash(requestContext = null) {
  const causal = Array.isArray(requestContext?.causalIds) && requestContext.causalIds.length
    ? requestContext.causalIds.map(String).join(',')
    : [
        requestContext?.source || 'unknown',
        requestContext?.chatId || '-',
        requestContext?.sourceMessageId || '-',
      ].join(':');
  return createHash('sha256').update(causal).digest('hex').slice(0, 12);
}

function toolResultMetadata(result) {
  let encoded = '';
  try { encoded = JSON.stringify(result); } catch (_) { encoded = '[unserializable]'; }
  return {
    bytes: Buffer.byteLength(encoded),
    outcome: result && typeof result === 'object' && result.error ? 'error' : 'ok',
  };
}

module.exports = { toolCallMetadata, toolLoopCausalHash, toolResultMetadata };

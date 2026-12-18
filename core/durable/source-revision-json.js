// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { isDeepStrictEqual } = require('node:util');
const NUMBER = Symbol('exact-json-number');
const error = code => Object.assign(new Error(code), { code });

function requireLosslessJSON() {
  let source;
  JSON.parse('1', (_key, value, context) => { source = context?.source; return value; });
  if (source !== '1' || typeof JSON.rawJSON !== 'function' || typeof JSON.isRawJSON !== 'function') {
    throw error('SOURCE_REVISION_JSON_RUNTIME_UNAVAILABLE');
  }
}

// Never expose a rounded Number as an authoritative unknown metadata value.
// The string entrypoint and ACK serialize this original numeric token directly.
class LosslessNumber {
  constructor(lexeme) { this.lexeme = lexeme; Object.freeze(this); }
  toJSON() { return JSON.rawJSON(this.lexeme); }
  [Symbol.toPrimitive](hint) { return hint === 'string' ? this.lexeme : Number(this.lexeme); }
}

function parseLossless(text) {
  requireLosslessJSON();
  if (typeof text !== 'string') throw error('SOURCE_REVISION_JSON_INVALID');
  try {
    return JSON.parse(text, (_key, value, context) => typeof value === 'number'
      ? new LosslessNumber(context.source) : value);
  } catch (_) { throw error('SOURCE_REVISION_JSON_INVALID'); }
}

function eventNumbers(record) {
  if (!record || record.type !== 'event-card') return record;
  const integer = value => {
    if (!(value instanceof LosslessNumber)) return value;
    const number = Number(value.lexeme);
    return Number.isSafeInteger(number) && decimal(value.lexeme) === decimal(JSON.stringify(number))
      ? number : value;
  };
  for (const key of ['schema', 'revision']) {
    record[key] = integer(record[key]);
  }
  if (record.sourceRevisionCommand?.appliedRevision instanceof LosslessNumber) {
    record.sourceRevisionCommand.appliedRevision = integer(record.sourceRevisionCommand.appliedRevision);
  }
  return record;
}
function parseEventRecord(text) { return eventNumbers(parseLossless(text)); }
function parseCommand(text) {
  const command = parseLossless(text);
  if (!command || typeof command !== 'object' || Array.isArray(command)) throw error('SOURCE_REVISION_JSON_INVALID');
  eventNumbers(command.record);
  return command;
}

// Exact decimal value without expanding e.g. 1e1000000 into a million zeros.
// JSON booleans/strings/objects remain different types, including objects that
// happen to contain keys named "rawJSON" or "lexeme".
function decimal(lexeme) {
  const parts = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(lexeme);
  if (!parts) throw error('SOURCE_REVISION_JSON_INVALID');
  let digits = (parts[2] + (parts[3] || '')).replace(/^0+/, '');
  if (!digits) return '0';
  const trailing = digits.length - digits.replace(/0+$/, '').length;
  digits = digits.slice(0, digits.length - trailing);
  const exponent = BigInt(parts[4] || '0') - BigInt((parts[3] || '').length) + BigInt(trailing);
  return parts[1] + digits + 'e' + exponent;
}
function comparable(value) {
  if (value instanceof LosslessNumber) return { [NUMBER]: decimal(value.lexeme) };
  if (typeof value === 'number') return { [NUMBER]: decimal(JSON.stringify(value)) };
  if (Array.isArray(value)) return value.map(comparable);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, comparable(part)]));
}
function sameValues(left, right) { return isDeepStrictEqual(comparable(left), comparable(right)); }

module.exports = { parseLossless, parseEventRecord, parseCommand, sameValues };

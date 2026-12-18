// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { createHash } = require('node:crypto');
const { realpathSync } = require('node:fs');
const { createConfigJsonStore } = require('./config-json-store.js');
const { withConfigWriteLock } = require('./config-write-lock.js');

const maxLimit = 100;
const allowedChangeKeys = new Set(['person', 'chatId', 'value']);
const utf8 = new TextDecoder('utf-8', { fatal: true });
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validLimit = value => Number.isInteger(value) && value >= 0 && value <= maxLimit;
const optionalLimit = value => value == null || validLimit(value);
const validChatId = value => (typeof value === 'string' && value.trim() !== '') || Number.isSafeInteger(value);
const revision = bytes => bytes === null ? null : createHash('sha256').update(bytes).digest('hex');

function failure(code, field, latest) {
  return Object.assign(new Error(code), { code, field, latest });
}

function validPerson(row) {
  return record(row) && optionalLimit(row.default)
    && (row.groups === undefined || (record(row.groups) && Object.values(row.groups).every(optionalLimit)));
}

function validGroup(group) {
  return record(group) && validChatId(group.chatId)
    && (group.title == null || typeof group.title === 'string')
    && (group.members === undefined || (Array.isArray(group.members) && group.members.every(name => typeof name === 'string')));
}

function parseTable(bytes) {
  const data = JSON.parse(utf8.decode(bytes));
  if (!record(data) || (data.version !== undefined && data.version !== 1) || !optionalLimit(data.familyDefault)
      || (data.people !== undefined && (!record(data.people) || !Object.values(data.people).every(validPerson)))
      || (data.groups !== undefined && (!Array.isArray(data.groups) || !data.groups.every(validGroup)))) {
    throw failure('bot_limits_unavailable');
  }
  return data;
}

function serializeTable(data) {
  const keys = new Set();
  JSON.stringify(data, (key, value) => {
    keys.add(key);
    return value;
  });
  // 使用属性清单保留字典顺序，包括形如数字的群 ID；按 UTF-8 比较与 Python 的码点顺序一致。
  const order = [...keys].map(key => [key, Buffer.from(key)]).sort((a, b) => Buffer.compare(a[1], b[1]));
  return JSON.stringify(data, order.map(([key]) => key), 2) + '\n';
}

function validateChanges(input, person) {
  const expected = input?.expectedRevision;
  const revisionValid = expected === null || (typeof expected === 'string' && /^[a-f0-9]{64}$/u.test(expected));
  if (!record(input) || !revisionValid || !Array.isArray(input.changes) || !input.changes.length) {
    throw failure('bot_limits_invalid', 'changes');
  }
  for (const change of input.changes) {
    if (!record(change) || !Object.hasOwn(change, 'value')
        || Object.keys(change).some(key => !allowedChangeKeys.has(key))
        || (change.person != null && change.person !== person)
        || (change.chatId != null && (change.person == null || !validChatId(change.chatId)))) {
      throw failure('bot_limits_invalid', 'changes');
    }
    if (change.value !== null && !validLimit(change.value)) throw failure('bot_limits_value', 'value');
  }
}

function setLimit(target, key, value) {
  if (value === null) delete target[key];
  else Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function applyChange(data, { person, chatId, value }) {
  if (person == null) {
    setLimit(data, 'familyDefault', value);
    return;
  }
  data.people ??= {};
  const row = Object.hasOwn(data.people, person) ? data.people[person] : {};
  setLimit(data.people, person, row);
  if (chatId == null) {
    setLimit(row, 'default', value);
    return;
  }
  chatId = String(chatId);
  setLimit(row.groups ??= {}, chatId, value);
  if (value === null) return;
  const groups = data.groups ??= [];
  const group = groups.find(entry => String(entry.chatId) === chatId);
  if (!group) groups.push({ chatId, title: chatId, members: [person] });
  else if (!group.members?.includes(person)) group.members = [...(group.members ?? []), person];
}

function createBotLimitsSettings({ file, person, owner, now = Date.now }) {
  const store = createConfigJsonStore(file, {
    initial: () => ({ version: 1, people: {} }),
    mode: 0o644, parse: parseTable, serialize: serializeTable,
  });
  function view(data, rev) {
    return {
      status: rev === null ? 'unconfigured' : 'configured',
      revision: rev, maxLimit, person,
      familyDefault: data.familyDefault ?? null, people: data.people ?? {}, groups: data.groups ?? [],
      updatedAt: data.updatedAt ?? null, updatedBy: data.updatedBy ?? null,
    };
  }
  function read(operation) {
    try {
      return operation();
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof TypeError || ['EACCES', 'EPERM', 'EISDIR', 'ELOOP'].includes(error.code)) {
        throw failure('bot_limits_unavailable');
      }
      throw error;
    }
  }
  function get() {
    const { config, bytes } = read(() => store.snapshot());
    return view(config, revision(bytes));
  }
  return {
    get,
    patch(input) {
      validateChanges(input, person);
      try {
        let lockFile;
        try { lockFile = realpathSync(file); } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          lockFile = file;
        }
        return withConfigWriteLock(lockFile, () => read(() => store.update((data, bytes) => {
          const rev = revision(bytes);
          if (input.expectedRevision !== rev) throw failure('bot_limits_conflict', undefined, view(data, rev));
          for (const change of input.changes) applyChange(data, change);
          data.updatedAt = now();
          data.updatedBy = owner;
          return view(data, revision(serializeTable(data)));
        })));
      } catch (error) {
        if (['conflict', 'CONFIG_CONFLICT'].includes(error.code)) {
          throw failure('bot_limits_conflict', undefined, get());
        }
        throw error;
      }
    },
  };
}

module.exports = { createBotLimitsSettings };

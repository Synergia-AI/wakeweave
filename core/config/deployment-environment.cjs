// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const aliases = require('./deployment-environment-aliases.cjs');

function environmentKey(name) {
  const prefix = Object.keys(aliases).find(key => name.startsWith(key));
  return prefix ? aliases[prefix] + name.slice(prefix.length) : name;
}

function environmentValue(name, env = process.env) {
  return env[name] ?? env[environmentKey(name)];
}

module.exports = { environmentKey, environmentValue };

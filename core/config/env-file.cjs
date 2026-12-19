// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');

function parseEnvText(text) {
  const env = {};
  for (const rawLine of String(text || '').split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/u);
    if (!match) continue;
    const key = match[1];
    const rawVal = match[2].trim();
    let val;
    if (rawVal && (rawVal[0] === '"' || rawVal[0] === '\'')) {
      const q = rawVal[0];
      const quoted = rawVal.match(q === '"'
        ? /^"((?:\\.|[^"\\])*)"(?:\s+#.*)?$/u
        : /^'([^']*)'(?:\s+#.*)?$/u);
      val = quoted ? quoted[1] : (rawVal.length >= 2 && rawVal.endsWith(q) ? rawVal.slice(1, -1) : rawVal);
    } else {
      val = rawVal.replace(/\s+#.*$/u, '').trim();
    }
    env[key] = val;
  }
  return env;
}

function readEnvFile(filePath, { required = false } = {}) {
  try {
    return parseEnvText(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    if (!required && error.code === 'ENOENT') return {};
    throw error;
  }
}

function readEnvFiles(dir, names = ['.env', '.env.openrouter']) {
  const env = {};
  for (const name of names) {
    Object.assign(env, readEnvFile(path.join(dir, name)));
  }
  return env;
}

module.exports = { parseEnvText, readEnvFile, readEnvFiles };

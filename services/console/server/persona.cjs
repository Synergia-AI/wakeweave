// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readJson, writeText, writeJson, privateDirectory, syncDirectory } = require('./files.cjs');
const { ConsoleError, invalid } = require('./errors.cjs');

const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,63}$/u;
const validId = id => typeof id === 'string' && idPattern.test(id);
const exists = file => fs.lstatSync(file, { throwIfNoEntry: false });

function createPersonas({ root, codeRoot, readNames, exampleNames, selectionFile, personaOverride }) {
  const example = path.join(codeRoot, 'persona', 'example');
  const custom = path.join(root, 'console', 'persona');

  function packs() {
    const directory = exists(custom);
    if (directory && !directory.isDirectory()) throw new Error('人格目录不可用');
    const entries = directory ? fs.readdirSync(custom, { withFileTypes: true }) : [];
    return [{ id: 'example', source: 'example' }, ...entries
      .filter(entry => entry.isDirectory() && entry.name !== 'example' && validId(entry.name)
        && exists(path.join(custom, entry.name, 'index.js'))?.isFile())
      .map(entry => ({ id: entry.name, source: 'custom' }))
      .sort((a, b) => a.id.localeCompare(b.id, 'en'))];
  }

  function activeEntry() {
    const selected = personaOverride ?? readJson(selectionFile).personaPack ?? 'example';
    if (selected === 'example') return { id: 'example', directory: example };
    const absolute = path.isAbsolute(selected);
    const directory = absolute && /\.(cjs|js)$/u.test(selected) ? path.dirname(selected)
      : absolute ? selected : path.join(codeRoot, 'persona', selected);
    const id = path.basename(directory);
    if (!validId(id) || (!absolute && selected !== id)) throw new Error('人格选择不可用');
    return { id, directory, entry: absolute && /\.(cjs|js)$/u.test(selected) ? selected : undefined };
  }

  function get() {
    const active = activeEntry();
    const listed = packs();
    if (!listed.some(pack => pack.id === active.id)) listed.push({ id: active.id, source: 'custom' });
    const names = active.directory === example ? exampleNames : readNames(active.directory, active.entry);
    return { active: active.id, packs: listed, names: Object.fromEntries(Object.keys(exampleNames)
      .map(key => [key, typeof names?.[key] === 'string' ? names[key] : exampleNames[key]])) };
  }

  function create({ id, fromPack, names }) {
    if (!validId(id) || id === 'example') throw invalid('id');
    if (fromPack !== 'example') throw invalid('fromPack');
    if (!names || typeof names !== 'object' || Array.isArray(names)) throw invalid('names');
    for (const [name, value] of Object.entries(names)) {
      if (!Object.hasOwn(exampleNames, name) || typeof value !== 'string') throw invalid('names');
    }

    privateDirectory(custom);
    const destination = path.join(custom, id);
    if (exists(destination)) throw new ConsoleError('conflict');
    const stage = fs.mkdtempSync(path.join(custom, '.pack-'));
    try {
      for (const entry of fs.readdirSync(example, { withFileTypes: true })) {
        if (!entry.isFile()) throw new Error('示例人格需要普通文件');
        if (entry.name === 'names.js') continue;
        writeText(path.join(stage, entry.name), fs.readFileSync(path.join(example, entry.name)));
      }
      const literals = JSON.stringify({ ...exampleNames, ...names }, null, 2);
      writeText(path.join(stage, 'names.js'),
        `// SPDX-License-Identifier: AGPL-3.0-only\n'use strict';\n\nmodule.exports = Object.freeze(${literals});\n`);
      fs.renameSync(stage, destination);
      syncDirectory(custom);
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
    return { id };
  }

  function activate({ id }) {
    if (!validId(id)) throw invalid('id');
    if (!packs().some(pack => pack.id === id)) throw new ConsoleError('not_found');
    const selected = id === 'example' ? example : path.join(custom, id);
    if (personaOverride != null) {
      if (activeEntry().directory !== selected || activeEntry().entry) throw new ConsoleError('conflict');
      return { id };
    }
    privateDirectory(path.dirname(selectionFile));
    writeJson(selectionFile, { ...readJson(selectionFile), personaPack: id === 'example' ? id : selected });
    return { id };
  }

  return { get, create, activate };
}

module.exports = { createPersonas };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

function listTrackedFiles() {
  if (fs.existsSync('.git')) {
    return execFileSync('git', ['ls-files', '--stage', '-z'], { encoding: 'utf8' })
      .split('\0').filter(Boolean)
      .map((entry) => {
        const sep = entry.indexOf('\t');
        return { file: entry.slice(sep + 1), executable: entry.startsWith('100755 ') };
      });
  }
  if (fs.existsSync('public-export.lock.json')) {
    const lock = JSON.parse(fs.readFileSync('public-export.lock.json', 'utf8'));
    return (lock.files || []).map((item) => ({ file: item.path, executable: item.mode === '0755' }));
  }
  const out = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const rel = path.relative('.', path.join(dir, ent.name)).split(path.sep).join('/');
      if (ent.isDirectory()) walk(path.join(dir, ent.name));
      else if (ent.isFile()) out.push({ file: rel, executable: Boolean(fs.statSync(rel).mode & 0o111) });
    }
  };
  walk('.');
  return out;
}

const entries = listTrackedFiles();
const source = /\.(?:[cm]?js|jsx|[cm]?ts|tsx|py|sh|bash|css|html)$/iu;
const limit = 500;
let checked = 0;
let violations = 0;
for (const { file, executable } of entries) {
  if (!source.test(file) && !executable) continue;
  const contents = fs.readFileSync(file, 'utf8');
  if (!source.test(file) && !contents.startsWith('#!')) continue;
  const lines = contents ? contents.split('\n').length - Number(contents.endsWith('\n')) : 0;
  checked++;
  if (lines > limit) {
    console.error(`${file}：${lines} 行，上限 ${limit} 行`);
    violations++;
  }
}
console.log(`源码行数核对 ${checked} 份，超限 ${violations} 份`);
process.exitCode = violations ? 1 : 0;

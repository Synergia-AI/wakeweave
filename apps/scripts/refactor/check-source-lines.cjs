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

// Only the two site pages are generated. Check their actual bytes, not a
// filename suffix or an editable "generated" banner. All inputs remain capped.
function generatedPages(entries) {
  const pages = ['site/index.html', 'site/en/index.html'];
  if (!entries.some(({ file }) => file === 'site/site.json' || pages.includes(file))) return new Map();
  const { renderSiteFiles } = require('../site/render-site.cjs');
  const read = (file) => fs.readFileSync(file, 'utf8');
  const outputs = new Map(renderSiteFiles(read, JSON.parse(read('site/site.json'))));
  return new Map(pages.map((file) => [file, Buffer.from(outputs.get(file))]));
}

const entries = listTrackedFiles();
const expected = generatedPages(entries);
const source = /\.(?:[cm]?js|jsx|[cm]?ts|tsx|py|sh|bash|css|html)$/iu;
const limit = 500;
let checked = 0;
let violations = 0;
for (const { file, executable } of entries) {
  if (!source.test(file) && !executable) continue;
  if (expected.has(file)) {
    if (!fs.readFileSync(file).equals(expected.get(file))) {
      console.error(`${file}：生成页面与模板不符，请运行 node apps/scripts/site/render-site.cjs`);
      violations++;
    }
    expected.delete(file);
    continue;
  }
  const contents = fs.readFileSync(file, 'utf8');
  if (!source.test(file) && !contents.startsWith('#!')) continue;
  const lines = contents ? contents.split('\n').length - Number(contents.endsWith('\n')) : 0;
  checked++;
  if (lines > limit) {
    console.error(`${file}：${lines} 行，上限 ${limit} 行`);
    violations++;
  }
}
for (const file of expected.keys()) {
  console.error(`${file}：缺少生成页面`);
  violations++;
}
console.log(`源码行数核对 ${checked} 份，超限 ${violations} 份`);
process.exitCode = violations ? 1 : 0;

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');

const entries = execFileSync('git', ['ls-files', '--stage', '-z'], { encoding: 'utf8' }).split('\0');
const source = /\.(?:[cm]?js|jsx|[cm]?ts|tsx|py|sh|bash|css|html)$/iu;
const limit = 500;
let checked = 0;
let violations = 0;
for (const entry of entries.filter(Boolean)) {
  const separator = entry.indexOf('\t');
  const file = entry.slice(separator + 1);
  const executable = entry.startsWith('100755 ');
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

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 派生文件：首行是正文摘要。内容随时能从原件重新算出，读不出、摘要不符一律当没有，写不成也不影响原件。
const fs = require('node:fs');
const { hash } = require('node:crypto');

function readDerived(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const cut = raw.indexOf('\n');
    const body = raw.slice(cut + 1);
    return cut > 0 && raw.slice(0, cut) === hash('sha256', body) ? JSON.parse(body) : null;
  } catch (_) { return null; }
}

// 临时名固定，崩溃留下的残件不会越积越多。两个进程撞在一起时摘要对不上，读的一方当作没有。
function writeDerived(file, value) {
  try {
    const body = JSON.stringify(value);
    fs.writeFileSync(`${file}.tmp`, `${hash('sha256', body)}\n${body}`, { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
    return true;
  } catch (_) { return false; }
}

module.exports = { readDerived, writeDerived };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');

const WORD = '[\\p{Script=Latin}\\p{M}\\p{N}_]';
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

function loadNameRules(file) {
  let entries;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file));
    entries = text.split(/\r?\n/u).map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));
  } catch {
    throw new Error('无法读取私密名单，请核对权限和 UTF-8 编码');
  }
  if (!entries.length) throw new Error('私密名单没有有效条目');
  return entries.map((entry, index) => {
    const literal = escape(entry);
    const source = /^[\x00-\x7f]+$/u.test(entry) ? `(?<!${WORD})${literal}(?!${WORD})` : literal;
    return { id: '私密名单', item: index + 1, pattern: new RegExp(source, 'giu') };
  });
}

module.exports = { loadNameRules };

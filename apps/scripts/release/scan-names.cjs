// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const { createHash } = require('node:crypto');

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

// 仅限官网双语题记和共创原文。限定文件、整行、出现次数及四个署名；其余字词仍走原检查。
const creditLines = new Map([
  ['site/templates/copy.json', [
    '6db3d6eaf50696b7dcc502f67c4a1f24bd455eb6441ec56bf552dc14c501c176',
    '185cfc99e47ad4d66223f7da8fb4c2cbe397990cb0f6045546d90b8d3801b5ec',
    'a36797c197e30fa52fce6f7b1249cb4c9e94ea86b241ce2fa5553a4dd2c995c2',
    '5f62863d85bd826d5de10016f9fd6b75a924ff0bb531d7acde6681c11f7d1b58',
  ]],
  ['site/index.html', [
    '9e23a5096ca9f90fda7c9b02a3f2d6334a7907be822e1b93f7f93f3bef7b76cc',
    '2c9b2413c7ba13b665825fb03a6cf190abe1b109139f29677961c791999ad903',
  ]],
  ['site/en/index.html', [
    'dfb4a861e041992c1ed450b8d17a28826a2b88606cf280900980500b791a879a',
    '6e8736a8078b7636b17943ec347c2a4e8903ac5a1f9d0c58295e73eceb5e2615',
  ]],
]);
const creditWords = new Set([
  'f961ba506fb3a9088c58fbee05a07f5841cf4c81eff57ab89f71112b907b9c65',
  '58922b7b0985021a47b28e9e7c5d27945da88f1a83dc3519b786b54c1d123303',
  'c35482a4b511e5a2ac5b34c610fb3f6eee56badd5f3ba6507cf35104c70f8786',
  'ec1205a5915589d9784dea72be0fbf0c0f7770a87e1b452e4a6f4c107af37a49',
]);
const digest = (value) => createHash('sha256').update(value).digest('hex');

function maskSiteCredits(file, source) {
  if (!creditLines.has(file)) return source;
  const remaining = new Set(creditLines.get(file));
  return source.split('\n').map((line) => {
    if (!remaining.size || !remaining.delete(digest(line))) return line;
    return line.replace(/[a-zA-Z]+/gu, (word) => creditWords.has(digest(word)) ? ' '.repeat(word.length) : word);
  }).join('\n');
}

module.exports = { loadNameRules, maskSiteCredits };

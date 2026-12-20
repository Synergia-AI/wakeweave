// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

const root = path.resolve(__dirname, '../..');
const checker = path.join(root, 'apps/scripts/refactor/check-source-lines.cjs');

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'site-lines-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const name of ['site/templates', 'site/site.json', 'site/index.html', 'site/en/index.html',
    'release/org-profile/README.md.tmpl']) {
    fs.cpSync(path.join(root, name), path.join(cwd, name), { recursive: true });
  }
  return cwd;
}

function check(cwd, status) {
  const result = spawnSync(process.execPath, [checker], { cwd, encoding: 'utf8' });
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result.stderr;
}

test('只认可与当前模板逐字相同的两份网页，不认可同路径的手改内容', (t) => {
  const cwd = fixture(t);
  check(cwd, 0);
  for (const name of ['site/index.html', 'site/en/index.html']) {
    const file = path.join(cwd, name);
    const original = fs.readFileSync(file);
    fs.writeFileSync(file, '<!-- manual -->\n');
    assert.ok(check(cwd, 1).includes(name));
    fs.writeFileSync(file, original);
  }
  fs.appendFileSync(path.join(cwd, 'site/templates/index.html'), '<!-- changed -->\n');
  assert.ok(check(cwd, 1).includes('site/index.html'));
});

test('不能通过缺失成品或模板跳过生成校验', (t) => {
  const cwd = fixture(t);
  fs.unlinkSync(path.join(cwd, 'site/templates/day.html'));
  assert.match(check(cwd, 1), /day\.html/u);
  const missing = fixture(t);
  fs.unlinkSync(path.join(missing, 'site/en/index.html'));
  fs.unlinkSync(path.join(missing, 'site/index.html'));
  assert.ok(check(missing, 1).includes('site/index.html'));
});

test('普通网页、手写模板、样式和脚本仍严格按 500 行判定', (t) => {
  const cwd = fixture(t);
  const names = ['site/other.html', 'site/templates/other.html', 'site/style.css', 'site/motion.js'];
  for (const name of names) fs.writeFileSync(path.join(cwd, name), 'x\n'.repeat(500));
  check(cwd, 0);
  for (const name of names) fs.appendFileSync(path.join(cwd, name), 'x');
  const error = check(cwd, 1);
  for (const name of names) assert.ok(error.includes(name + '：501'));
});

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { codeRoot } = require('../../../core/config/deploy-root.js');
const { lockName, plainPath, sha256 } = require('./agent-public-lock.cjs');

const root = codeRoot();
const lockPath = plainPath(root, lockName);
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' });
const files = tracked.split('\0').filter(file => file && file !== lockName).sort().map(file => {
  const absolute = plainPath(root, file);
  const bytes = fs.readFileSync(absolute);
  const rawMode = fs.statSync(absolute).mode;
  const mode = (rawMode & 0o111) ? '0755' : '0644';
  return { path: file, mode, size: bytes.length, sha256: sha256(bytes) };
});
const expected = `${JSON.stringify({ version: 1, files }, null, 2)}\n`;
if (process.argv.length === 2) {
  fs.writeFileSync(lockPath, expected);
  console.log(`已更新 ${files.length} 份文件的本地哈希锁`);
} else if (process.argv.length === 3 && process.argv[2] === '--check') {
  if (!tracked.split('\0').includes(lockName) || fs.readFileSync(lockPath, 'utf8') !== expected) {
    console.error('发行锁与检出不一致。若为 Dependabot 更新，请先核对 Action 提交或镜像摘要的来源。');
    console.error('确认改动后，按贡献指南装配示例档案，在公开检出根目录依次运行');
    console.error('node apps/scripts/export/refresh-public-lock.cjs');
    console.error('node apps/scripts/export/refresh-public-lock.cjs --check');
    console.error('npm run -s verify:public');
    console.error('将 public-export.lock.json 与改动提交到同一个 PR，再运行两项 CI。');
    process.exitCode = 1;
  } else {
    console.log(`发行锁与检出的 ${files.length} 份文件一致`);
  }
} else {
  throw new Error('用法：node apps/scripts/export/refresh-public-lock.cjs [--check]');
}

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { checkExampleAddresses } = require('./example-addresses.cjs');

const lockName = 'public-export.lock.json';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function checkedPath(root, file) {
  const parts = file.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part === '.git' || /[\\:\0]/u.test(part))) {
    throw new Error(`非法快照路径：${file}`);
  }
  return path.join(root, ...parts);
}

function plainPath(root, file) {
  const absolute = checkedPath(root, file);
  let cursor = root;
  const parts = file.split('/');
  for (const [index, part] of parts.entries()) {
    cursor = path.join(cursor, part);
    const stat = fs.lstatSync(cursor);
    const valid = index === parts.length - 1 ? stat.isFile() : stat.isDirectory();
    if (!valid) throw new Error(`快照路径须由真实目录和普通文件组成：${file}`);
  }
  return absolute;
}

function verifyPublicLock(root) {
  const lockPath = plainPath(root, lockName);
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  if (lock.version !== 1 || !Array.isArray(lock.files) || !lock.files.length) throw new Error('快照锁格式无效');
  const seen = new Set();
  for (const { path: file, size, mode, sha256: digest } of lock.files) {
    if (typeof file !== 'string' || file === lockName || seen.has(file)) throw new Error('快照锁含非法或重复路径');
    seen.add(file);
    const absolute = plainPath(root, file);
    const bytes = fs.readFileSync(absolute);
    const permissions = (fs.statSync(absolute).mode & 0o777).toString(8).padStart(4, '0');
    if (bytes.length !== size || sha256(bytes) !== digest || permissions !== mode) {
      throw new Error(`快照大小、哈希或权限与锁不一致：${file}`);
    }
    checkExampleAddresses(file, bytes);
  }
  return lock.files.length;
}

module.exports = { checkedPath, plainPath, lockName, sha256, verifyPublicLock };

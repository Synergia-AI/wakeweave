// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function forgetOwner(directory, owner) {
  try {
    fs.unlinkSync(path.join(directory, owner));
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  try {
    fs.rmdirSync(directory);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error;
  }
}

function findDeadOwner(lock) {
  let names;
  try {
    names = fs.readdirSync(lock);
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
  for (const name of names) {
    const match = /^(\d+)-[a-f0-9-]+$/.exec(name);
    if (!match) continue;
    try {
      process.kill(Number(match[1]), 0);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
      forgetOwner(lock, name);
      return true;
    }
  }
  return names.length === 0;
}

function conflict() {
  return Object.assign(new Error('配置版本已变化或正在写入，请重新读取。'), { code: 'conflict' });
}

function withConfigWriteLock(file, operation) {
  const lock = file + '.lock';
  const candidate = fs.mkdtempSync(lock + '-');
  const owner = process.pid + '-' + randomUUID();
  let acquired = false;
  try {
    fs.writeFileSync(path.join(candidate, owner), '', { mode: 0o600 });
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        // 目录中包含唯一所有者，替换时无法覆盖仍持有锁的非空目录。
        fs.renameSync(candidate, lock);
        acquired = true;
        return operation();
      } catch (error) {
        if (acquired || !['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
        if (!findDeadOwner(lock)) throw conflict();
      }
    }
    throw conflict();
  } finally {
    if (acquired) forgetOwner(lock, owner);
    else fs.rmSync(candidate, { recursive: true, force: true });
  }
}

module.exports = { conflict, withConfigWriteLock };

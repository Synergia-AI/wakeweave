// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { fsyncDirectory } = require('../../../core/durable/compile-journal-io.js');
const { conflict, withConfigWriteLock } = require('../../../core/config/config-write-lock.js');

function readBytes(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function readJson(bytes, fallback) {
  if (bytes === null) return fallback;
  try {
    const data = JSON.parse(bytes);
    if (data?.schema === 1) return data;
  } catch { /* 配置内容可能含凭据，解析错误只报告文件类型。 */ }
  throw new Error('线路库文件格式无效。');
}

function atomicWrite(file, value) {
  const temp = file + '.' + randomUUID() + '.tmp';
  const fd = fs.openSync(temp, 'wx', 0o600);
  let pending = true;
  try {
    try {
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
    pending = false;
    fsyncDirectory(path.dirname(file));
  } finally {
    if (pending) fs.unlinkSync(temp);
  }
}

function createStationStore(root) {
  const catalogFile = path.join(root, 'stations.json');
  const secretDir = path.join(root, 'secrets');
  const secretFile = path.join(secretDir, 'stations.json');

  function secureSecretDirectory(create = false) {
    if (create) {
      try {
        fs.mkdirSync(secretDir, { mode: 0o700 });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
    const info = fs.lstatSync(secretDir, { throwIfNoEntry: false });
    if (!info) return false;
    if (!info.isDirectory() || info.uid !== process.getuid()) throw new Error('线路库密钥目录无效。');
    // 备份恢复可能改变权限。由文件所有者在读写之前恢复私有模式。
    if ((info.mode & 0o7777) !== 0o700) fs.chmodSync(secretDir, 0o700);
    return true;
  }

  function readSecretBytes() {
    if (!secureSecretDirectory()) return null;
    let fd;
    try {
      fd = fs.openSync(secretFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      if (error.code === 'ELOOP') throw new Error('线路库密钥文件无效。');
      throw error;
    }
    try {
      const info = fs.fstatSync(fd);
      if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1) throw new Error('线路库密钥文件无效。');
      if ((info.mode & 0o7777) !== 0o600) fs.fchmodSync(fd, 0o600);
      return fs.readFileSync(fd, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  }

  function read() {
    for (let attempt = 0; attempt < 3; attempt++) {
      const bytes = readBytes(catalogFile);
      const catalog = readJson(bytes, { schema: 1, revision: 0, stations: [] });
      if (!Number.isSafeInteger(catalog.revision) || catalog.revision < 0 || !Array.isArray(catalog.stations)) {
        throw new Error('线路库目录格式无效。');
      }
      if (bytes === null) return { catalog, keys: {}, bytes, secretBytes: null };
      const secretBytes = readSecretBytes();
      const { keys } = readJson(secretBytes, { keys: {} });
      if (!keys || typeof keys !== 'object' || Array.isArray(keys)
          || Object.values(keys).some((key) => typeof key !== 'string')) {
        throw new Error('线路库密钥文件格式无效。');
      }
      // 密钥轮换先公布未验证状态。目录改变时重读，避免把旧验证和新密钥拼在一起。
      if (readBytes(catalogFile) === bytes) return { catalog, keys, bytes, secretBytes };
    }
    throw conflict();
  }

  function write(before, stations, keys, { invalidate } = {}) {
    return withConfigWriteLock(catalogFile, () => {
      if (readBytes(catalogFile) !== before.bytes
          || (before.bytes !== null && readSecretBytes() !== before.secretBytes)) throw conflict();
      const catalog = { schema: 1, revision: before.catalog.revision, stations };
      const writeCatalog = (entries) => atomicWrite(catalogFile, { ...catalog, revision: ++catalog.revision, stations: entries });
      if (keys === before.keys) return writeCatalog(stations);
      // 已验证密钥更换时先撤下旧验证，进程在中途退出也不会启用未经验证的密钥。
      if (invalidate) {
        writeCatalog(before.catalog.stations.map((station) =>
          station.id === invalidate ? { ...station, models: [], verification: null } : station));
      }
      // 新增先落密钥，孤立密钥不参与路由，下一次密钥写入收回。
      secureSecretDirectory(true);
      fsyncDirectory(root);
      atomicWrite(secretFile, { schema: 1, keys: Object.fromEntries(stations
        .filter(({ id }) => Object.hasOwn(keys, id)).map(({ id }) => [id, keys[id]])) });
      writeCatalog(stations);
    });
  }

  return { read, write };
}

module.exports = { createStationStore };

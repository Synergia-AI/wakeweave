// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { ConsoleError } = require('./errors.cjs');

function syncDirectory(directory) {
  const fd = fs.openSync(directory, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function privateDirectory(directory) {
  try {
    fs.mkdirSync(directory, { mode: 0o700 });
    syncDirectory(path.dirname(directory));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (!fs.lstatSync(directory).isDirectory()) throw new Error('需要本地目录');
  fs.chmodSync(directory, 0o700);
  return directory;
}

function readText(file, fallback) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return fallback;
  }
}

function readJson(file, fallback = {}) {
  const value = JSON.parse(readText(file, JSON.stringify(fallback)));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('需要 JSON 对象');
  return value;
}

function writeText(file, value, { expected } = {}) {
  const directory = path.dirname(file);
  const temporary = path.join(directory, `.${path.basename(file)}.${randomUUID()}.tmp`);
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, value);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (expected !== undefined && readText(file, null) !== expected) throw new ConsoleError('conflict');
    fs.renameSync(temporary, file);
    syncDirectory(directory);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function writeJson(file, value, options) {
  writeText(file, JSON.stringify(value, null, 2) + '\n', options);
}

module.exports = { privateDirectory, readText, readJson, writeText, writeJson, syncDirectory };

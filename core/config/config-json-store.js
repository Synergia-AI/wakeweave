// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function fingerprint(stat) {
  return [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs, stat.size].join(':');
}

function readSnapshot(file) {
  const real = fs.realpathSync(file);
  const fd = fs.openSync(real, 'r');
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    const bytes = fs.readFileSync(fd);
    const stat = fs.fstatSync(fd, { bigint: true });
    if (fingerprint(before) !== fingerprint(stat)) throw conflict();
    return { real, bytes, stat };
  } finally {
    fs.closeSync(fd);
  }
}

function conflict() {
  return Object.assign(new Error('配置在写入期间被改过，请再试一次。'), { code: 'CONFIG_CONFLICT' });
}

function createConfigJsonStore(file, {
  initial, mode = 0o600, parse = bytes => JSON.parse(bytes.toString('utf8')),
  serialize = (config, newline) => JSON.stringify(config, null, 2) + (newline ? '\n' : ''),
} = {}) {
  function current() {
    try {
      return readSnapshot(file);
    } catch (error) {
      if (!initial || error.code !== 'ENOENT' || fs.lstatSync(file, { throwIfNoEntry: false })) throw error;
      return null;
    }
  }

  function decode(snapshot) {
    return snapshot ? parse(snapshot.bytes) : initial();
  }

  return {
    file,
    read: () => decode(current()),
    snapshot() {
      const before = current();
      return { config: decode(before), bytes: before?.bytes ?? null };
    },
    // 同进程调用在同步的读取、变更、复核和替换内完成，模型与号池共用。
    update(change, { newline, fileMode } = {}) {
      const before = current();
      const config = decode(before);
      const result = change(config, before?.bytes ?? null);
      if (result?.unchanged) return result;
      const target = before?.real ?? file;
      const directory = path.dirname(target);
      const temp = path.join(directory, `.${path.basename(target)}.${randomUUID()}.tmp`);
      let pending = false;
      try {
        const fd = fs.openSync(temp, 'wx', 0o600);
        pending = true;
        try {
          const own = fs.fstatSync(fd, { bigint: true });
          if (before && (own.uid !== before.stat.uid || own.gid !== before.stat.gid)) {
            fs.fchownSync(fd, Number(before.stat.uid), Number(before.stat.gid));
          }
          fs.fchmodSync(fd, fileMode ?? (before ? Number(before.stat.mode & 0o7777n) : mode));
          fs.writeFileSync(fd, serialize(config, newline ?? before?.bytes.at(-1) === 10));
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        let again;
        try { again = current(); } catch { throw conflict(); }
        if (before) {
          if (!again || again.real !== before.real || fingerprint(again.stat) !== fingerprint(before.stat)
              || !again.bytes.equals(before.bytes)) throw conflict();
          fs.renameSync(temp, target);
          pending = false;
        } else {
          if (again) throw conflict();
          // 用不可覆盖的同目录硬链接公布新文件，遇到外部进程抢先建表时保留它的文件。
          try { fs.linkSync(temp, target); } catch (error) {
            if (error.code === 'EEXIST') throw conflict();
            throw error;
          }
          fs.unlinkSync(temp);
          pending = false;
        }
        try {
          const dir = fs.openSync(directory, 'r');
          try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
        } catch { /* 原子替换已经完成，目录同步在部分文件系统上不受支持。 */ }
        return result;
      } finally {
        if (pending) fs.unlinkSync(temp);
      }
    },
  };
}

module.exports = { createConfigJsonStore };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const delay = 30 * 60 * 1000;

function dead(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); }
  catch (error) { return error.code === 'ESRCH'; }
  return false;
}

// 只由桥的写入方执行。权限不足、进程号复用和符号链接均保留。
function cleanup(file, log) {
  const dir = path.dirname(file);
  const base = path.basename(file);
  const prefixes = [base + '.tmp-', base + '.compact-floor.json.tmp-'];
  let cleaned = 0, failed = 0;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const prefix = prefixes.find(value => entry.name.startsWith(value));
      if (!prefix) continue;
      const match = /^([1-9]\d*)-.+$/.exec(entry.name.slice(prefix.length));
      if (!match || !dead(Number(match[1]))) continue;
      try {
        fs.unlinkSync(path.join(dir, entry.name));
        cleaned++;
      } catch (error) { if (error.code !== 'ENOENT') failed++; }
    }
  } catch (error) { if (error.code !== 'ENOENT') failed++; }
  if (cleaned || failed) log(`[spool] ${base} 清理 ${cleaned} 个已退出进程的临时文件，失败 ${failed} 个`);
}

class InboxCompactionGuard {
  constructor(file, log) {
    this.log = log;
    this.base = path.basename(file);
    this.marker = file + '.compact-floor.json.pending';
    cleanup(file, log);
  }

  // 在分配新索引或写临时账之前留痕。即使 V8 直接 abort，也有上次开始时间。
  begin() {
    if (Date.now() < this.retryAt) return false;
    try {
      const stat = fs.lstatSync(this.marker, { throwIfNoEntry: false });
      if (stat) {
        if (!stat.isFile()) throw Error('压缩标记类型异常');
        this.retryAt = stat.mtimeMs + delay;
        if (Date.now() < this.retryAt) {
          this.log(`[spool] 警告：${this.base} 上次压缩未结束，跳过本次压缩，${new Date(this.retryAt).toISOString()} 后再试`);
          return false;
        }
        fs.unlinkSync(this.marker);
      }
      fs.writeFileSync(this.marker, String(process.pid), { flag: 'wx', flush: true, mode: 0o600 });
      return true;
    } catch (error) {
      this.failed(error);
      return false;
    }
  }

  failed(error) {
    this.retryAt = Date.now() + delay;
    this.log(`[spool] 警告：${this.base} 压缩失败（${error.code || error.name}），保留原账，30 分钟后再试`);
  }

  complete() {
    try { fs.unlinkSync(this.marker); }
    catch (error) { this.log(`[spool] 警告：${this.base} 未能清除压缩标记（${error.code}）`); }
  }
}

module.exports = { InboxCompactionGuard };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');

function writeAtomic(filePath, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(filePath), 0o700);
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const streaming = typeof content === 'function';
  // 只清理由本次独占创建的临时账。普通文本调用方沿用原来的写入路径。
  const out = streaming ? fs.openSync(tmp, 'wx', mode) : null;
  try {
    if (streaming) {
      try { content(line => fs.writeFileSync(out, line)); }
      finally { fs.closeSync(out); }
    } else fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
    fs.chmodSync(tmp, mode);
    const fd = fs.openSync(tmp, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    // rename preserves the already-hardened inode mode and is the commit point.
    // A redundant chmod afterwards could throw after disk changed but before the
    // caller publishes its matching in-memory indexes.
    fs.renameSync(tmp, filePath);
  } catch (error) {
    if (streaming) {
      try { fs.unlinkSync(tmp); } catch (_) { /* 保留最初的写入错误。 */ }
    }
    throw error;
  }
  // rename 的目录项也尽力落盘；部分平台不允许 fsync directory，那里安全忽略。
  try {
    const dirFd = fs.openSync(path.dirname(filePath), 'r');
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } catch (_) {}
}

function appendDurable(filePath, content, mode = 0o600, repairTornTail = null, locate = false, onSynced, completeRow) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(filePath), 0o700);
  const fd = fs.openSync(filePath, 'a+', mode);
  let source;
  try {
    // 在写入前调整权限，避免已同步的停止记录因事后 chmod 失败而绕过索引。
    if ((fs.fstatSync(fd).mode & 0o7777) !== mode) fs.fchmodSync(fd, mode);
    // 上一次写到一半留下的半行（从没进内存索引）先存证据再截掉，否则之后每次追加都失败。
    // 只有明确开了 tornTailRecovery 的写入方（桥本身）才截；别的进程、别的调用方行为不变。
    if (repairTornTail) require('./jsonl-append-separator').repairTornJsonlTail(fd, filePath, repairTornTail, completeRow);
    const size = fs.fstatSync(fd).size;
    const separator = require('./jsonl-append-separator').jsonlAppendSeparator(fd, size, completeRow);
    // 首次导入的多行快照不能分次追加。原样复制旧前缀，保留所有既有位置，改名后再发布。
    if (typeof content === 'function') {
      let publish;
      writeAtomic(filePath, write => {
        const buffer = Buffer.allocUnsafe(64 * 1024);
        for (let pos = 0; pos < size; pos += buffer.length) {
          const slice = buffer.subarray(0, Math.min(size - pos, buffer.length));
          write(require('./file-range').readRange(fd, pos, slice));
        }
        if (separator) write(separator);
        publish = content(filePath, size + separator.length, line => write(line + '\n'));
        if (fs.fstatSync(fd).size !== size) throw Error('durable_inbox_record_changed');
      }, mode);
      publish();
      return;
    }
    const bytes = Buffer.from(separator + content, 'utf8');
    const start = size + separator.length;
    let offset = 0;
    while (offset < bytes.length) {
      const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
      if (written <= 0) throw Object.assign(new Error('durable_inbox_short_write'), { code: 'EIO' });
      offset += written;
    }
    fs.fsyncSync(fd);
    // 有其他追加者抢先写入时，不能把它的位置挂到本次提交；热索引仍能服务到压缩或重开。
    if (locate) {
      try {
        if (fs.fstatSync(fd).size === size + bytes.length) {
          source = { file: filePath, offset: start, raw: bytes.subarray(separator.length) };
        }
      } catch (_) { /* 已经同步成功，无法确定位置时使用本次写入的对象。 */ }
    }
    // 关闭句柄也可能报错，已同步的记录仍应先交给索引，关闭错误继续向上传递。
    onSynced?.(source);
  } finally { fs.closeSync(fd); }
  return source;
}

module.exports = { appendDurable, writeAtomic };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const { hash } = require('node:crypto');
const { inboxLines, readRange } = require('../../core/durable/file-range');
const { completePublicationRow } = require('../publication/publication-byte-window');
const { projectInboxActivity } = require('./heartbeat-inbox-projection');

const fingerprintBytes = 512;

function inboxVersion(stat) {
  return JSON.stringify([stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
}

function fingerprint(fd, offset) {
  const length = Math.min(offset, fingerprintBytes);
  const bytes = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const count = fs.readSync(fd, bytes, read, length - read, offset - length + read);
    if (!count) return null;
    read += count;
  }
  return hash('sha256', bytes);
}

// 引擎可能先于桥启动。旧大行只需核对 JSON 并移动游标，不要在活动视图里重建全部回执。
function* activityLines(fd, size, from) {
  for (const { raw, length, offset } of inboxLines(fd, size, from)) {
    const terminated = offset + length < size;
    if (!raw && completePublicationRow(fd, offset, length)) {
      yield { offset, length, terminated, raw: Buffer.alloc(0) };
    } else {
      yield { offset, length, terminated, raw: raw ?? readRange(fd, offset, Buffer.allocUnsafe(length)) };
    }
  }
}

function createHeartbeatInboxCursor(file, owners) {
  let saved = null;
  return {
    invalidate() { saved = null; },
    read() {
      // 一次只读到打开那一刻的长度（同一个 fd 读完）。桥在后面接着追加、压缩时换成新文件，
      // 同一个文件描述符上的后续追加和路径替换不影响本次读取。尾部未写完的行留待下次。这样持续追加也不会让快照被误判为读中变化。
      const fd = fs.openSync(file, 'r');
      let stat, prior, projection, signature;
      try {
        stat = fs.fstatSync(fd);
        if (!stat.isFile()) throw new Error('heartbeat_activity_source_not_file');
        // 同长度但时间戳变动可能是原地改写，直接重读。增长时才验证换行边界前的窗口。
        if (saved && stat.dev === saved.dev && stat.ino === saved.ino && stat.size > saved.size
            && fingerprint(fd, saved.projection.offset) === saved.signature) prior = saved;
        const offset = prior?.projection.offset ?? 0;
        try {
          projection = projectInboxActivity(activityLines(fd, stat.size, offset), owners, prior?.projection);
        } catch (error) {
          if (error.message === 'durable_inbox_record_changed') throw Error('heartbeat_activity_source_changed_during_read');
          throw error;
        }
        // 桥可能正在原地截去断尾。只有读足启读时的长度，才能发布本次快照。
        if (projection.readEnd !== stat.size) throw new Error('heartbeat_activity_source_changed_during_read');
        signature = prior && projection.offset === offset ? prior.signature : fingerprint(fd, projection.offset);
      } finally { fs.closeSync(fd); }
      return {
        inbox: projection.inbox, messages: projection.messages, tailMessage: projection.tailMessage,
        extendsObservations: Boolean(prior && !prior.parsedTail),
        version: inboxVersion(stat),
        commit() {
          const sealed = projection.commit();
          saved = signature === null ? null : {
            dev: stat.dev, ino: stat.ino, size: stat.size, projection: sealed, signature, parsedTail: projection.parsedTail,
          };
        },
      };
    },
  };
}

module.exports = { createHeartbeatInboxCursor, inboxVersion };

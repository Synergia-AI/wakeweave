// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 停桥后将最新一代还原给旧程序。只生成新文件，绝不覆盖现役账或退回迁移前的消息进度。
// 另供两份压缩金标逐字节核对。独立解码，不调用线上快照读写器。
const fs = require('node:fs');
const { createHash, hash } = require('node:crypto');
const { inflateSync, deflateSync } = require('node:zlib');
const { fileLines } = require('../../../core/durable/file-lines');

const BLOCK_PREFIX = Buffer.from('{"state":"heartbeat-publication-block"');
const READY_PREFIX = Buffer.from('{"state":"heartbeat-publication-ready"');
const MAX_CONTROL_ROW_BYTES = 2 * 1024 * 1024;

function unpackInbox(file, write, checkEncoding = false) {
  const fd = fs.openSync(file, 'r');
  const before = fs.fstatSync(fd);
  const digest = createHash('sha256');
  let count = 0, length = 0, committed = false, end = 0;
  const invalid = () => Error('分块快照缺失、损坏或未提交，拒绝回退');
  try {
    for (const { raw, offset, terminated } of fileLines(fd, before.size)) {
      if (!terminated) throw invalid();
      end = offset + raw.length + 1;
      const isBlockPrefix = raw.length >= BLOCK_PREFIX.length && raw.subarray(0, BLOCK_PREFIX.length).equals(BLOCK_PREFIX);
      const isReadyPrefix = raw.length >= READY_PREFIX.length && raw.subarray(0, READY_PREFIX.length).equals(READY_PREFIX);
      const row = (isBlockPrefix || isReadyPrefix)
        ? (raw.length <= MAX_CONTROL_ROW_BYTES ? JSON.parse(raw.toString('utf8')) : null)
        : null;
      if (isBlockPrefix && !row) throw invalid();
      if (row?.state === 'heartbeat-publication-block') {
        if (committed || row.index !== count || length !== 65536 * count) throw invalid();
        digest.update(hash('sha256', raw, 'buffer'));
        const bytes = inflateSync(Buffer.from(row.heartbeatPublications, 'base64'), { maxOutputLength: 65536 });
        if (!bytes.length || bytes.length > 65536) throw invalid();
        if (checkEncoding) {
          const data = deflateSync(bytes, { level: 3 }).toString('base64');
          const expected = { state: 'heartbeat-publication-block', index: count, heartbeatPublications: data };
          if (!raw.equals(Buffer.from(JSON.stringify(expected)))) throw invalid();
        }
        count++;
        length += bytes.length;
        write(bytes);
        continue;
      }
      if (count && !committed) {
        const meta = { version: 2, length, digest: digest.digest('hex') };
        const expected = { state: 'heartbeat-publication-ready', heartbeatPublications: meta };
        if (!raw.equals(Buffer.from(JSON.stringify(expected)))) throw invalid();
        committed = true;
      } else {
        write(raw);
      }
      write(Buffer.from('\n'));
    }
    const after = fs.statSync(file);
    if ((count > 0 && !committed) || end !== before.size || ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].some(k => before[k] !== after[k])) throw invalid();
  } finally { fs.closeSync(fd); }
}

function convert(source, destination) {
  const fd = fs.openSync(destination, 'wx', 0o600);
  try {
    try {
      unpackInbox(source, chunk => fs.writeFileSync(fd, chunk));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  } catch (error) {
    fs.unlinkSync(destination);
    throw error;
  }
}

if (require.main === module) {
  if (process.argv.length !== 4) throw Error('用法：node apps/scripts/cutover/inbox-v1.cjs <已停写的分块账> <新文件>');
  convert(process.argv[2], process.argv[3]);
  console.log('已生成旧格式副本，请核对发信链尾、收件状态和游标后再切换。');
}
module.exports = { unpackInbox, convert };

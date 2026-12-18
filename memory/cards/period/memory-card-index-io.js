// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

function appendFsynced(filePath, entry, { settlement = false } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(filePath), 0o700);
  const fd = fs.openSync(filePath, 'a+', 0o600);
  try {
    // 上一次追加若只写进半行（ENOSPC/断电），下一条记录会和它拼成
    // 同一行，读的时候整行被当坏行跳过——新记录跟着一起丢。追加前看末尾，缺换行就先补一个。
    const { size } = fs.fstatSync(fd);
    let prefix = '';
    if (size > 0) {
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      // 结算续写保留残尾原字节。先追加非法 JSON 标记，防止补分隔符时提交未核对的正文。
      if (last[0] !== 0x0a) prefix = settlement ? '!\n' : '\n';
    }
    const bytes = Buffer.from(`${prefix}${JSON.stringify(entry)}\n`, 'utf8');
    for (let offset = 0; offset < bytes.length;) {
      const count = fs.writeSync(fd, bytes, offset, bytes.length - offset);
      if (count <= 0) throw new Error('追加写入未前进');
      offset += count;
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(filePath, 0o600);
}

function readJsonl(filePath) {
  let raw = '';
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const entries = [];
  const lines = raw.split('\n');
  lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    try { entries.push(JSON.parse(line)); } catch (_) {}
  }
  return entries;
}

function sourceDigest(sourceIds) {
  return createHash('sha256')
    .update([...new Set((sourceIds || []).map(String))].sort().join('\n'))
    .digest('hex')
    .slice(0, 24);
}

module.exports = { appendFsynced, readJsonl, sourceDigest };

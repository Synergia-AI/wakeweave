// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const { readFileLines } = require('../../../core/durable/file-lines.js');

// 上一次追加若只写进半行（ENOSPC/断电），下一条记录会和它拼成
// 同一行，读的时候整行被当坏行跳过——新记录跟着一起丢。追加前看末尾，缺换行就先补一个。
function appendIndexLine(filePath, text) {
  const fd = fs.openSync(filePath, 'a+', 0o600);
  try {
    const { size } = fs.fstatSync(fd);
    let prefix = '';
    if (size > 0) {
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      if (last[0] !== 0x0a) prefix = '\n';
    }
    const bytes = Buffer.from(`${prefix}${text}`, 'utf8');
    for (let offset = 0; offset < bytes.length;) {
      const count = fs.writeSync(fd, bytes, offset, bytes.length - offset);
      if (count <= 0) throw new Error('追加写入未前进');
      offset += count;
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function readJsonl(file, parse = JSON.parse) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const { raw } of readFileLines(file)) {
    const t = raw.toString('utf8').trim();
    if (!t) continue;
    try { out.push(parse(t)); } catch (error) {
      if (error.code === 'SOURCE_REVISION_JSON_RUNTIME_UNAVAILABLE') throw error;
      // 坏行跳过，不猜；宿主缺保真能力不是坏行。
    }
  }
  return out;
}

module.exports = { appendIndexLine, readJsonl };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 心跳发布账本的一条记录怎么成形：按上一条接 seq 和 previousHash，再对除 hash 以外的整条算哈希。
// 收件箱里的发布账（heartbeat-inbox-publication.js）和旧账导入（heartbeat-publication-reconciliation.js）都按这个规矩造记录；
// 原来函数写在前者里，后者在函数体里反过来 require 前者，两个文件绕成循环。单独成文件后两边都只依赖这里。

const { hash: digest } = require('node:crypto');

function recordHash(record) {
  const { hash, ...body } = record;
  return digest('sha256', JSON.stringify(body));
}
function nextRecord(records, type, payload, id, at) {
  const record = JSON.parse(JSON.stringify({ version: 1, seq: records.length + 1,
    id, at, type, payload, previousHash: records.lastHash !== undefined ? records.lastHash : records.at(-1)?.hash ?? null }));
  record.hash = recordHash(record);
  return record;
}
module.exports = { recordHash, nextRecord };

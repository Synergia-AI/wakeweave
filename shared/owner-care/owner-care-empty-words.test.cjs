// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const fictionalCast = require('../../test/helpers/fictional-cast.cjs');
// 验证词表为空时，普通消息不会被当作身体不适或生气。
// 只用临时目录里的合成 config，不碰真实配置和状态目录。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-care-empty-'));
process.env.OWNER_CARE_DIR = dir;
process.env.OWNER_CARE_STATE_DIR = path.join(dir, 'state');
const care = require('./owner-care.cjs');
// loadConfig 按 mtime 缓存：每次写完把 mtime 往后推，保证读到新内容。
let bump = 0;
const write = (cfg) => {
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(cfg));
  bump += 5000; fs.utimesSync(file, new Date(), new Date(Date.now() + bump));
  return care.loadConfig(dir);
};
try {
  let cfg = write({ ownerUserId: '1', hurt: [], heat: [] });
  assert.ok(cfg, '空表仍是合法配置');
  assert.strictEqual(care.classify('今天吃了桂花糕', cfg), null, '两张表都空：什么都不认');
  assert.strictEqual(care.noteOwnerMessage({ text: '随便一句', member: fictionalCast.peerB.toLowerCase(), cfg }), null, '空表不推状态');
  cfg = write({ ownerUserId: '1', hurt: ['受不了'], heat: [] });
  assert.strictEqual(care.classify('我真的受不了了', cfg), 'hurt', '疼表照常');
  assert.strictEqual(care.classify('今天吃了桂花糕', cfg), null, '冒火表空：不把普通话判成冒火');
  cfg = write({ ownerUserId: '1', hurt: ['', '受不了'], heat: [''] });
  assert.strictEqual(care.classify('今天吃了桂花糕', cfg), null, '表里混进空串也不能匹配一切');
  assert.strictEqual(care.classify('我真的受不了了', cfg), 'hurt');
  console.log('owner-care empty words: all passed');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }

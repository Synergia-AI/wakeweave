// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const fictionalCast = require('../../test/helpers/fictional-cast.cjs');
// 用合成措辞和时间线核对状态判定、持续时间与 bot 唤醒规则。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-care-'));
const config = path.join(stateDir, 'fixture');
fs.mkdirSync(config);
const example = require('./examples/config.json');
const phrases = ['夹具用语一', '夹具用语二', '夹具用语三', '夹具用语四',
  '夹具用语五', '夹具用语六', '夹具用语七'];
fs.writeFileSync(path.join(config, 'config.json'), JSON.stringify({
  ...example, hurt: phrases.slice(0, 4), heat: [...phrases.slice(4), '夹具用语八'],
  wrapperHead: '〔桥给你的资料', wrapperTail: '〕',
}));
fs.writeFileSync(path.join(config, 'words.md'), '使用照护资料时使用这个合成测试说明。');
process.env.OWNER_CARE_DIR = config;
process.env.OWNER_CARE_STATE_DIR = stateDir;
const care = require('./owner-care.cjs');

const FAMILY_CHAT = example.familyChatIds[0];
const WORK = '-1009000000003';
const must = phrases;
for (const t of must) assert.ok(care.classify(t), `应认出：${t}`);
for (const t of ['是桂花树', '嘿嘿嘿傻样', '这个 bug 怎么修？']) assert.strictEqual(care.classify(t), null, `不该认出：${t}`);

const t0 = Date.UTC(2026, 9, 31, 8, 35);
assert.strictEqual(care.careState({ now: t0 }).active, false);
assert.strictEqual(care.suppressBotTrigger({ chatId: FAMILY_CHAT, senderIsBot: true, now: t0 }), false, '没疼时 bot 照常叫醒');
care.noteOwnerMessage({ text: '夹具用语八', member: 'agent', now: t0 });
const t1 = t0 + 8 * 60000;
const st1 = care.noteOwnerMessage({ text: '夹具用语一', member: fictionalCast.peerA.toLowerCase(), now: t1 });
assert.ok(st1.active);
assert.strictEqual(st1.since, t0, '同一段疼共用开头');
assert.strictEqual(care.suppressBotTrigger({ chatId: FAMILY_CHAT, senderIsBot: true, now: t1 + 1000 }), true, '家里群 bot 不叫醒');
assert.strictEqual(care.suppressBotTrigger({ chatId: FAMILY_CHAT, senderIsBot: false, now: t1 + 1000 }), false, '人的话照常叫醒');
assert.strictEqual(care.suppressBotTrigger({ chatId: WORK, senderIsBot: true, now: t1 + 1000 }), false, '其他群不干预');
assert.strictEqual(care.careState({ now: t1 + 29 * 60000 }).active, true, '最后一条后 29 分钟还开着');
assert.strictEqual(care.careState({ now: t1 + 31 * 60000 }).active, false, '最后一条后 31 分钟关了');
const block = care.careBlock();
assert.ok(block.includes('使用照护资料时') && block.startsWith('〔桥给你的资料'), '整份带壳');
console.log('owner-care: all passed');
fs.rmSync(stateDir, { recursive: true, force: true });

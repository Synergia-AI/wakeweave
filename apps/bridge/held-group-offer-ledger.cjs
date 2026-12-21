// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const fs = require('node:fs');
const path = require('node:path');

// 群回复送达说不清、整批被扣住以后，「已经推给人类」的小账：哪封、哪个群、几点扣下。
// 只有推送功能上线以后扣下的才会记进来，所以上线前的旧扣件永远不会被自动推；桥重启后
// 只从这本账里找一天内的扣件补推。账只留最近 7 天，先写临时文件再改名；读坏了当空账：
// 宁可重启后少推一次，也不猜着多推。
const HELD_GROUP_OFFER_FILE = '.group-held-offers.json';
const KEEP_MS = 7 * 24 * 3600_000;

function createHeldGroupOfferLedger({ directory, clock = Date.now, log = () => {} }) {
  const file = path.join(directory, HELD_GROUP_OFFER_FILE);

  function read() {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return parsed?.offers && typeof parsed.offers === 'object' ? parsed.offers : {};
    } catch (error) {
      if (error.code !== 'ENOENT') log(`[group-held-offer] 推送小账读不了，当作空账：${diagnosticError(error)}`);
      return {};
    }
  }

  // 同一封只记第一次扣下的时刻，重复记账不改时间。
  function record(effectId, chatId) {
    const now = clock();
    const offers = read();
    if (offers[effectId]) return offers[effectId];
    const kept = Object.fromEntries(Object.entries(offers).filter(([, offer]) => now - Number(offer?.heldAt) < KEEP_MS));
    kept[effectId] = { chatId: String(chatId), heldAt: now };
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, offers: kept }), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return kept[effectId];
  }

  function recent(windowMs) {
    const now = clock();
    return Object.entries(read())
      .filter(([, offer]) => now - Number(offer?.heldAt) < windowMs)
      .map(([effectId, offer]) => ({ effectId, chatId: String(offer.chatId), heldAt: Number(offer.heldAt) }));
  }

  return { record, recent };
}

module.exports = { createHeldGroupOfferLedger, HELD_GROUP_OFFER_FILE };

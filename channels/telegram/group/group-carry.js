// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

// 图片如果只附在收到的那一批，下一批模型只能看到占位和成员描述，容易丢掉第一次看到的内容。
// 因此每群保存以下两类材料，在下一批请求中附带：
//   images：最近的原图（原物区），20 分钟内最多 2 张，有新图顶掉旧图；
//   looks ：他自己在 look 字段里写下的第一眼（快照），30 分钟内最多 3 条。
// 只是请求时的附带材料，不进持久历史，不改任何消息原文。

const fs = require('node:fs');
const path = require('node:path');
const { albumIdsOf } = require('./group-album-hold.cjs');

const IMAGE_TTL_MS = 20 * 60 * 1000;
const IMAGE_MAX = 2;
const LOOK_TTL_MS = 30 * 60 * 1000;
const LOOK_MAX = 3;
const LOOK_MAX_CHARS = 220;
// 最近十条实际发送的群回复中，若至少六条第一句以感叹号收尾，在下一请求的输出格式前附一条私下提醒。
// 离线重放显示简短提醒可减少重复起手式。提醒不引用原句或替角色下结论。
const SPOKEN_MAX = 10;
const OPENER_NOTE_AT = 6;
// 第一句：到第一个句号、问号、感叹号或换行为止。句尾的「～」是他颜文字的一部分，去掉再看。
function opensWithBang(text) {
  const trimmed = String(text || '').trim();
  const first = (trimmed.match(/^[\s\S]*?[。！？!?\n]/)?.[0] ?? trimmed).trim().replace(/[～~]+$/, '');
  return /[！!]$/.test(first);
}

function createGroupCarry({ file, now = () => Date.now(), log = () => {} } = {}) {
  let state = { chats: {} };
  if (file) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.chats && typeof parsed.chats === 'object') state = parsed;
    } catch (_) {}
  }

  function chat(chatId) {
    const key = String(chatId);
    if (!state.chats[key]) state.chats[key] = { images: [], looks: [] };
    const entry = state.chats[key];
    if (!Array.isArray(entry.images)) entry.images = [];
    if (!Array.isArray(entry.looks)) entry.looks = [];
    return entry;
  }

  function prune(entry, at) {
    entry.images = entry.images.filter((item) => at - Number(item.at || 0) <= IMAGE_TTL_MS).slice(-IMAGE_MAX);
    entry.looks = entry.looks.filter((item) => at - Number(item.at || 0) <= LOOK_TTL_MS).slice(-LOOK_MAX);
  }

  function save() {
    if (!file) return;
    try {
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (error) {
      log(`[group-carry] 写盘失败（只影响重启后的原物区/快照，不影响回复）：${diagnosticError(error)}`);
    }
  }

  // 这一批之前留下、仍在时限内、且不在这一批里的原图。
  function carriedImages(chatId, batch = []) {
    const at = now();
    const entry = chat(chatId);
    prune(entry, at);
    const inBatch = new Set(batch.map((message) => String(message.messageId)));
    // 这一批里有人引用了原物区的某条，那张图已经当「引用的图」送了，不再重复送。
    for (const message of batch) {
      for (const image of message.images || []) if (image?.quoted) inBatch.add(String(image.quotedMessageId));
    }
    // 同相册因额度拆开时，上一批已经交过的成员不能再作为留图插入下一批。
    const albums = albumIdsOf(batch);
    return entry.images.filter(item => !inBatch.has(String(item.messageId))
      && !(item.mediaGroupId && albums.has(String(item.mediaGroupId))));
  }

  function rememberImages(chatId, batch = []) {
    const at = now();
    const entry = chat(chatId);
    let changed = false;
    for (const message of batch) {
      if (message.contextOnly) continue;
      // 引用的图是别人那条的，不记到这条发送者名下。
      const images = Array.isArray(message.images) ? message.images.filter((image) => image && !image.quoted) : [];
      if (!images.length) continue;
      entry.images = entry.images.filter((item) => String(item.messageId) !== String(message.messageId));
      entry.images.push({
        at,
        messageId: message.messageId,
        ...(message.mediaGroupId ? { mediaGroupId: message.mediaGroupId } : {}),
        sentAt: message.sentAt || message.receivedAt || null,
        sender: message.senderName || message.senderUsername || null,
        senderId: message.senderId === undefined || message.senderId === null ? null : String(message.senderId),
        images: images.slice(0, 2),
      });
      changed = true;
    }
    prune(entry, at);
    if (changed) save();
  }

  function recentLooks(chatId) {
    const at = now();
    const entry = chat(chatId);
    prune(entry, at);
    return entry.looks.slice();
  }

  function rememberLook(chatId, look, targetMessageIds = []) {
    const text = String(look || '').replace(/\s+/g, ' ').trim();
    if (!text) return;
    const at = now();
    const entry = chat(chatId);
    entry.looks.push({
      at,
      text: Array.from(text).slice(0, LOOK_MAX_CHARS).join(''),
      targetMessageIds: (targetMessageIds || []).slice(-6),
    });
    prune(entry, at);
    save();
  }

  // 他这一批真的发出去的群回复（不分群），只留最近 10 条的「第一句是不是感叹号收尾」。
  function rememberSpoken(texts = []) {
    const spoken = (Array.isArray(state.spoken) ? state.spoken : []).slice();
    const at = now();
    let changed = false;
    for (const text of texts) {
      if (!String(text || '').trim()) continue;
      spoken.push({ at, bang: opensWithBang(text) });
      changed = true;
    }
    if (!changed) return;
    state.spoken = spoken.slice(-SPOKEN_MAX);
    save();
  }
  // Delivery identity and its original ACK time make retries/restarts a projection, not a new utterance.
  // Keep only the newest ten: replaying an older receipt cannot displace newer speech.
  function rememberDelivered({ id, text, at }) {
    if (typeof id !== 'string' || !id || !String(text || '').trim() || !Number.isFinite(at)) return;
    const spoken = Array.isArray(state.spoken) ? state.spoken : [];
    if (spoken.some(item => item.id === id)) return;
    const next = [...spoken, { id, at, bang: opensWithBang(text) }]
      .sort((a, b) => a.at - b.at || String(a.id || '').localeCompare(String(b.id || ''))).slice(-SPOKEN_MAX);
    if (JSON.stringify(next) === JSON.stringify(spoken)) return;
    state.spoken = next;
    save();
  }
  // 到 6 条才返回纸条，不到返回 null。
  function openerNote() {
    const spoken = Array.isArray(state.spoken) ? state.spoken.slice(-SPOKEN_MAX) : [];
    const count = spoken.filter((item) => item.bang).length;
    return spoken.length >= SPOKEN_MAX && count >= OPENER_NOTE_AT
      ? `（只给你看）你最近 ${SPOKEN_MAX} 条群回复里，有 ${count} 条用的是同一种开头。` : null;
  }

  return { carriedImages, rememberImages, recentLooks, rememberLook, rememberSpoken, rememberDelivered, openerNote };
}

module.exports = {
  createGroupCarry,
  IMAGE_TTL_MS,
  IMAGE_MAX,
  LOOK_TTL_MS,
  LOOK_MAX,
  LOOK_MAX_CHARS,
  SPOKEN_MAX,
  OPENER_NOTE_AT,
  opensWithBang,
};

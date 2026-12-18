// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// 各座桥共用的贴纸标记，初次接入用户选定的合集。
// 一条消息去掉首尾空白后恰好是 [贴纸:名字]（或 [sticker:key]）→ 桥改发合集里那张真贴纸，
// 和 🎲 变骰子同一个路子。名字可以写菜单里的 key、中文名或 emoji；两套合集撞名时写「合集/key」。
// 自动更新允许多套合集并存，
// 菜单由 sync-packs.cjs 自动补新贴纸；每次发都现读菜单，桥不用重启就认得新贴纸。
// file_id 每个 bot 各不相同：菜单只记 file_unique_id，各桥用自己的 token 调 getStickerSet 现换。
const fs = require('node:fs');
const path = require('node:path');

// 列表顺序即撞名时的优先级，同一 emoji 先取第一个合集的条目。
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');
const MENU_FILES = ['stickerMenuOne', 'stickerMenuTwo'].map(key => path.join(__dirname, runtimeName(key)));
const DEFAULT_MENU_FILE = MENU_FILES[0];
const MARKER = /^\[\s*(?:贴纸|sticker)\s*[:：]\s*([^\]\n]{1,40}?)\s*\]$/iu;
const bare = (value) => String(value ?? '').replace(/️/g, '').trim();

function parseStickerMarker(text) {
  const match = MARKER.exec(String(text ?? '').trim());
  return match ? bare(match[1]) : null;
}

function loadStickerMenu(menuFile = DEFAULT_MENU_FILE) {
  try {
    const menu = JSON.parse(fs.readFileSync(menuFile, 'utf8'));
    return typeof menu?.set === 'string' && Array.isArray(menu.stickers) && menu.stickers.length ? menu : null;
  } catch {
    return null;
  }
}

function loadStickerMenus(menuFiles = MENU_FILES) {
  return menuFiles.map((f) => loadStickerMenu(f)).filter(Boolean);
}

// menus 可以是一份菜单（旧用法）或菜单数组；返回的条目带上 set
function findSticker(menus, choice) {
  const list = Array.isArray(menus) ? menus : menus ? [menus] : [];
  let want = bare(choice);
  if (!list.length || !want) return null;
  let only = null;
  const scoped = /^([A-Za-z][A-Za-z0-9_]*)\s*[/:：]\s*(.+)$/u.exec(want);
  if (scoped && list.some((m) => m.set.toLowerCase() === scoped[1].toLowerCase())) {
    only = scoped[1].toLowerCase();
    want = bare(scoped[2]);
  }
  const lower = want.toLowerCase();
  const tests = [(s) => s.key === lower, (s) => s.name === want, (s) => bare(s.emoji) === want];
  for (const test of tests) {
    for (const menu of list) {
      if (only && menu.set.toLowerCase() !== only) continue;
      const hit = menu.stickers.find(test);
      if (hit) return { ...hit, set: menu.set };
    }
  }
  return null;
}

// fetchSet(name) → Telegram 的 StickerSet（{ stickers: [{ file_id, file_unique_id }] }）
function createStickerResolver({ fetchSet, menuFile, menuFiles, ttlMs = 6 * 3600_000, now = Date.now } = {}) {
  if (typeof fetchSet !== 'function') throw new TypeError('fetchSet required');
  const files = menuFiles || (menuFile ? [menuFile] : MENU_FILES);
  const cache = new Map(); // set → { at, byUid }
  return async function resolveSticker(choice) {
    const menus = loadStickerMenus(files);
    if (!menus.length) throw new Error('sticker menu unavailable');
    const entry = findSticker(menus, choice);
    if (!entry) throw new Error(`unknown sticker "${bare(choice)}"`);
    let hit = cache.get(entry.set);
    if (!hit || now() - hit.at > ttlMs || !hit.byUid.has(entry.uid)) {
      const set = await fetchSet(entry.set);
      const stickers = Array.isArray(set?.stickers) ? set.stickers : [];
      hit = { at: now(), byUid: new Map(stickers.map((s) => [s.file_unique_id, s.file_id])) };
      cache.set(entry.set, hit);
    }
    const fileId = hit.byUid.get(entry.uid);
    if (!fileId) throw new Error(`sticker ${entry.key} is no longer in pack ${entry.set}`);
    return { fileId, entry, set: entry.set };
  };
}

// 给提示词用的菜单：每套合集一段，「合集名：key emoji中文名（用途）；…」
function stickerMenuLine(menuFile) {
  const menus = menuFile ? [loadStickerMenu(menuFile)].filter(Boolean) : loadStickerMenus();
  return menus.map((m) => `${m.set}：${m.stickers.map((s) => `${s.key} ${s.emoji}${s.name}（${s.use}）`).join('；')}`).join('\n');
}

module.exports = {
  parseStickerMarker, loadStickerMenu, loadStickerMenus, findSticker, createStickerResolver, stickerMenuLine,
  DEFAULT_MENU_FILE, MENU_FILES,
};

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 问题场景：模型看动态贴纸只看到某一帧，跟贴纸描述对不上
// （只截到空场的一道竖条；看到半眯眼，菜单却写着闭眼）。
// 动画本身改成多帧拼图（attachment-cache 的 stickerImagePayload）；这里再补一路：
// 收到的是自家贴纸包（菜单里登记过 file_unique_id）时，把菜单里写好的名字和样子一起递进去。
// 菜单由调用方注入（桥装配时给 sticker-marker 的 loadStickerMenus），读不到就什么也不加。

function createStickerMenuNote({ loadMenus = () => [] } = {}) {
  function noteFor(message) {
    const sticker = message?.sticker;
    const uid = sticker?.file_unique_id;
    if (!uid) return null;
    let menus = [];
    try { menus = loadMenus() || []; } catch (_) { return null; }
    for (const menu of menus) {
      const hit = (menu?.stickers || []).find((entry) => entry && entry.uid === uid);
      if (!hit) continue;
      const name = hit.name || hit.key || '';
      const look = String(hit.look || '').trim();
      return `这张是自家贴纸包 ${menu.set} 里的「${name}」${look ? `，菜单里写的样子：${look}` : ''}（说明是画好以后照整段动画写的，和画面对不上时以画面为准）。`;
    }
    return null;
  }

  function annotate(message, result) {
    const note = noteFor(message);
    if (!note || !result || typeof result !== 'object') return result;
    const notes = Array.isArray(result.notes) ? result.notes : [];
    return { ...result, notes: [...notes, note] };
  }

  return { noteFor, annotate };
}

module.exports = { createStickerMenuNote };

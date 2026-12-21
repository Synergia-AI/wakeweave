// SPDX-License-Identifier: AGPL-3.0-only
// Telegram 相册聚合
//
// 病象：人类在 Telegram 里一次选中三张图发出来，机器回了三条——一张图一条。
// 这不是模型的问题，是 Telegram 的投递方式：一个"相册"在 Bot API 里**不是**
// 一条消息，而是 N 条各带一张图的独立 update，彼此只靠同一个 `media_group_id`
// 关联。桥如果收到一条就投喂一轮，自然就是一图一答。
//
// 官方没有"这个相册总共几张"的字段，也没有结束标志。业界通行做法只有一条：
// 按 media_group_id 攒一个很短的静默窗口，窗口内不再有同组新消息就当收齐。
//
// 这里刻意**不阻塞轮询、也不推迟落盘**：
//   - 每条 update 仍然照旧独立 fsync 进 durable inbox（崩溃安全不受影响）；
//   - 合并只发生在 dispatch 阶段——窗口没到就跳过本轮，挂一个定时器到点再来，
//     而不是 sleep 在收消息的那条路上。
// 崩溃重启后内存状态是空的，重放的那批会重新等一个窗口再合并，最多多等 1 秒。

const DEFAULT_ALBUM_WINDOW_MS = 1200;

function albumIdOf(update) {
  const message = update?.message;
  if (!message) return null;
  const id = message.media_group_id;
  return id === undefined || id === null || id === '' ? null : String(id);
}

function albumKeyOf(update, albumId) {
  const message = update?.message;
  if (!message) return null;
  return JSON.stringify([
    String(message.chat?.id ?? ''),
    String(message.message_thread_id ?? ''),
    String(albumId),
  ]);
}

/** 同一相册必须同群、同话题；跨聊天的相同 id 不该被并到一起。 */
function sameConversation(a, b) {
  const ma = a?.message; const mb = b?.message;
  if (!ma || !mb) return false;
  if (String(ma.chat?.id) !== String(mb.chat?.id)) return false;
  return String(ma.message_thread_id ?? '') === String(mb.message_thread_id ?? '');
}

function createAlbumBatcher({
  windowMs = DEFAULT_ALBUM_WINDOW_MS,
  now = () => Date.now(),
} = {}) {
  // (chat, thread, media_group_id) -> 最后一次发现新成员的时刻与已见 update。
  const albumStates = new Map();

  return {
    /**
     * 决定这条 update 现在该怎么处理。
     *   { action: 'single' }                    不是相册，照常单条处理
     *   { action: 'wait', waitMs, albumId }     是相册但窗口没到，本轮先跳过
     *   { action: 'merge', updates, albumId }   收齐了，这些 update 合成一个 turn
     * updates 按 update_id 升序，第一条是主 update（承载文本/回复关系）。
     */
    pendingOptions(update) {
      const albumId = albumIdOf(update);
      return { selectUpdate: other => albumId !== null && albumIdOf(other) === albumId && sameConversation(other, update) };
    },
    plan(update, pendingUpdates = []) {
      const albumId = albumIdOf(update);
      if (!albumId) return { action: 'single' };

      const at = now();
      const batchKey = albumKeyOf(update, albumId);
      const group = pendingUpdates
        .filter((candidate) => albumIdOf(candidate) === albumId && sameConversation(candidate, update))
        .sort((a, b) => Number(a.update_id) - Number(b.update_id));
      const updates = group.length ? group : [update];
      const memberIds = new Set(updates.map((candidate) => String(candidate.update_id)));
      let state = albumStates.get(batchKey);
      if (!state) {
        state = { lastSeen: at, memberIds };
        albumStates.set(batchKey, state);
      } else {
        const hasNewMember = [...memberIds].some((id) => !state.memberIds.has(id));
        if (hasNewMember) state.lastSeen = at;
        for (const id of memberIds) state.memberIds.add(id);
      }
      const elapsed = at - state.lastSeen;
      if (elapsed < windowMs) {
        return { action: 'wait', waitMs: windowMs - elapsed, albumId, batchKey };
      }

      return { action: 'merge', updates, albumId, batchKey };
    },

    /** 一个相册处理完就忘掉它，避免内存状态无限增长。 */
    forget(batchKey) {
      if (batchKey) albumStates.delete(batchKey);
    },

    /** 仅供测试与排障。 */
    size() {
      return albumStates.size;
    },
  };
}

// 私聊逐条回答会让接连发来的输入彼此割裂并长时间排队。开始处理时合并同一聊天中后续排队且尚未动过的消息。
// 只合干净的：都没开始处理过（没失败过、引擎那边没有它的旧请求）、不是命令、不是相册、同一个聊天；
// 中间夹着一条不能合的就停在那儿，后面的照旧按顺序来。不等窗口：他闲着时人类发一条，照旧马上答。
const { getTelegramMessageText, hasTelegramAttachments } = require('../media/image-utils.cjs');
const MAX_FOLLOW_UPS = 8;
function followUpEligible(entry, isRecoveryUpdate) {
  const message = entry?.update?.message;
  if (!message || entry.update.ownerEditMedia || message.chat?.type !== 'private' || message.media_group_id) return false;
  if (entry.state !== 'received' || Number(entry.attempts || 0) > 0 || entry.engineRecovery || entry.engineAcks?.length) return false;
  if (isRecoveryUpdate(entry.update)) return false;
  const text = String(message.text ?? message.caption ?? '').trim();
  return !text.startsWith('/') && Boolean(text || hasTelegramAttachments(message));
}

function planFollowUps(update, entries = [], { isRecoveryUpdate = () => false, isBatched = () => false } = {}) {
  const updateId = Number(update?.update_id);
  const primary = entries.find((entry) => Number(entry.updateId) === updateId);
  if (!primary || !followUpEligible(primary, isRecoveryUpdate) || isBatched(updateId)) return [];
  const followers = [];
  for (const entry of entries.filter((item) => Number(item.updateId) > updateId)
    .sort((a, b) => Number(a.updateId) - Number(b.updateId))) {
    if (!sameConversation(entry.update, update)) continue;
    if (!followUpEligible(entry, isRecoveryUpdate) || isBatched(Number(entry.updateId))) break;
    followers.push(entry.update);
    if (followers.length >= MAX_FOLLOW_UPS) break;
  }
  return followers;
}

// 主消息与同会话最早八条已足够；命令或失败项必须留在候选中充当屏障。
planFollowUps.pendingOptions = update => ({
  selectUpdate: (other, id) => id >= Number(update.update_id) && sameConversation(other, update),
  limit: MAX_FOLLOW_UPS + 1,
});

// 人类改了合并那一轮里的一条：在整轮原话里只换这一句。后面那几条从它自己的标签后面找，免得换到前面引用里的同一句；
// 找不到原句（比如原句只有附件）就在末尾注明人类改成了什么，整轮别的话一个字不动。
function followUpPiece(message, primary, body = getTelegramMessageText(message)) {
  const quote = message.reply_to_message?.text || message.reply_to_message?.caption || '';
  const from = message.reply_to_message?.from?.first_name || message.reply_to_message?.from?.username || '';
  const cited = quote ? `[引用${from}：${quote.slice(0, 300)}]` : '';
  if (primary) return cited ? `${cited}\n${body}` : body;
  return body || cited ? `\n\n[接着发来的消息 ${message.message_id}]${cited ? ' ' + cited : ''}\n${body}` : '';
}

function replaceEditedFollowUp(whole, messages, edits, messageId, newText) {
  const text = String(whole || '');
  const render = overrides => messages.map((m, index) => followUpPiece(m, index === 0, overrides[m.message_id])).join('').trim();
  const old = render(edits);
  const next = { ...edits, [messageId]: newText };
  // The transcript may include attachment summaries. Only replace the structured prefix;
  // never search within a quote, another member's text, or an attachment.
  if (messages.some(m => m.message_id === messageId) && old &&
      (text === old || text.startsWith(old + '\n'))) {
    return { text: render(next) + text.slice(old.length), replaced: true, edits: next };
  }
  return { text: `${text}\n\n[她把消息 ${messageId} 改成了]\n${newText}`, replaced: false, edits };
}

module.exports = { createAlbumBatcher, planFollowUps, followUpPiece, replaceEditedFollowUp, DEFAULT_ALBUM_WINDOW_MS };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 群相册等待。
//
// Telegram 的一组相册（同一 media_group_id 的多张图）在 Bot API 里是多条独立 update，
// 彼此可以隔一秒以上才到；桥还要先下载附件才把它放进群攒批。群攒批的单条窗口只有
// 200ms，于是第一张单独成批先答，后面几张排到下一批——他只看着一张图说话。
//
// 这里只记每组相册的动静，不碰批本身：
//   · announce：入站一看到成员就报到（附件下载之前），处理完（入队或被挡掉）调返回的 settle；
//   · touch：成员入队时记一下；
//   · holdUntil：pending 里有相册成员时，批至少等到「这组最后一次动静 + quietMs」，
//     还有报到未 settle 的成员就一直等，但总等待不超过「第一次动静 + maxWaitMs」。
// 按 (chat, album) 记，不同群里相同的 id 互不相干。

class GroupAlbumHold {
  constructor({ quietMs = 1500, maxWaitMs = 10000, now = () => Date.now() } = {}) {
    this.quietMs = Math.max(0, Number(quietMs) || 0);
    this.maxWaitMs = Math.max(this.quietMs, Number(maxWaitMs) || 0);
    this.now = now;
    this.albums = new Map();
  }

  key(chatId, albumId) {
    return `${String(chatId)}\u0000${String(albumId)}`;
  }

  entry(chatId, albumId) {
    const key = this.key(chatId, albumId);
    let entry = this.albums.get(key);
    if (!entry) {
      const at = this.now();
      entry = { firstAt: at, lastAt: at, inflight: 0 };
      this.albums.set(key, entry);
    }
    return entry;
  }

  announce(chatId, albumId) {
    this.sweep();
    const entry = this.entry(chatId, albumId);
    entry.inflight += 1;
    entry.lastAt = this.now();
    let settled = false;
    return () => {
      if (settled) return;
      settled = true;
      entry.inflight = Math.max(0, entry.inflight - 1);
      entry.lastAt = Math.max(entry.lastAt, this.now());
    };
  }

  touch(chatId, albumId) {
    const entry = this.entry(chatId, albumId);
    entry.lastAt = Math.max(entry.lastAt, this.now());
  }

  /** 返回这些相册允许开批的最早时刻；0 表示不用等。 */
  holdUntil(chatId, albumIds) {
    let until = 0;
    for (const albumId of albumIds) {
      const entry = this.albums.get(this.key(chatId, albumId));
      if (!entry) continue;
      const cap = entry.firstAt + this.maxWaitMs;
      const wanted = entry.inflight > 0 ? cap : entry.lastAt + this.quietMs;
      until = Math.max(until, Math.min(wanted, cap));
    }
    return until;
  }

  /** 批已取走、且没有成员还在路上的相册，可以忘掉。 */
  forget(chatId, albumIds) {
    for (const albumId of albumIds) {
      const key = this.key(chatId, albumId);
      if ((this.albums.get(key)?.inflight || 0) === 0) this.albums.delete(key);
    }
  }

  // 报到后从没入队、也早过了上限的旧记录，顺手清掉，免得常驻进程里越攒越多。
  sweep() {
    const staleBefore = this.now() - Math.max(this.maxWaitMs * 6, 60_000);
    for (const [key, entry] of this.albums) {
      if (entry.lastAt < staleBefore) this.albums.delete(key);
    }
  }
}

function albumIdsOf(messages) {
  const ids = new Set();
  for (const message of messages) {
    if (message?.mediaGroupId !== undefined && message.mediaGroupId !== null && message.mediaGroupId !== '') {
      ids.add(String(message.mediaGroupId));
    }
  }
  return ids;
}

module.exports = { GroupAlbumHold, albumIdsOf };

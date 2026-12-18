// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 群消息编号见证。超级群的消息编号逐条连续分配。桥收得到群里别人的每一条（人、家里和外面的 bot、入群这类服务消息），
// 收不到自己发的；自己发出去拿到回执的那些，编号在回执里，这里也记下。
// 判据：从「发送开始前已经知道的最后一个编号」到「之后见到的第一条、服务器时间不早于给定秒数的消息」之间，
// 每个编号都对得上号（别人发的，或自己拿到回执的），就说明这次说不清的那条没有生成消息。
// 对不上号的编号（看不见的消息、被删掉的消息、别的原因占掉的号）一律算核实不了：只会让核实不了变多，不会误判没进群。
const KEEP_PER_CHAT = 400;
const MAX_CHATS = 400;

function createGroupMessageWitness({ clock = Date.now, monotonic = () => performance.now(), setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const chats = new Map();
  // 仅在进程启动时校准一次，用于排除延迟到达的旧服务端消息，之后不随校时倒退。
  const epoch = clock() - monotonic();
  const requests = new Map();
  let order = 0;

  // 只认本进程在请求前见过的编号。查不到、跨群或被挤出窗口时不能推断未发。
  function beginRequest(chatId, requestId) {
    if (!String(chatId).startsWith('-')) return;
    const seen = chat(chatId).seen;
    const afterId = seen.size ? Math.max(...seen.keys()) : null;
    requests.set(requestId, { chatId: String(chatId), afterId, order: ++order, at: monotonic() });
    if (requests.size > KEEP_PER_CHAT) requests.delete(requests.keys().next().value);
  }

  function serverCutoff(tick) {
    return Math.ceil((epoch + tick) / 1000);
  }

  function anchor(chatId, requestIds) {
    let first;
    for (const id of requestIds) {
      const start = requests.get(id);
      if (!start?.afterId || start.chatId !== String(chatId)) return null;
      if (!first || start.order < first.order) first = start;
    }
    return first;
  }

  function chat(chatId) {
    const key = String(chatId);
    const entry = chats.get(key) ?? { seen: new Map(), waiters: new Set() };
    chats.delete(key);
    chats.set(key, entry);
    if (chats.size > MAX_CHATS) {
      const [oldest, stale] = chats.entries().next().value;
      chats.delete(oldest);
      // 见证窗口被淘汰，正在等待的复核也只能转人工。
      for (const waiter of stale.waiters) waiter(true);
    }
    return entry;
  }

  function remember(message, own) {
    const chatId = message?.chat?.id;
    const id = Number(message?.message_id);
    if (chatId == null || !String(chatId).startsWith('-') || !Number.isSafeInteger(id) || id <= 0) return;
    const entry = chat(chatId);
    if (!entry.seen.has(id)) entry.seen.set(id, { date: Number(message.date) || null, at: clock(), tick: monotonic(), own });
    if (entry.seen.size > KEEP_PER_CHAT) {
      const oldest = [...entry.seen.keys()].sort((a, b) => a - b).slice(0, entry.seen.size - KEEP_PER_CHAT);
      for (const stale of oldest) entry.seen.delete(stale);
    }
    for (const waiter of [...entry.waiters]) waiter();
  }

  // 收到的群消息（别人发的）。
  function observe(message) { remember(message, false); }
  // 自己发出去拿到回执的消息（相册回执是一组）：编号算对上号。回执里的时间也是服务器给的，一样能闭合窗口。
  function noteSent(result) { for (const message of Array.isArray(result) ? result : [result]) remember(message, true); }

  // 仅供旧诊断工具显示，不能作为补发依据。
  function lastKnownBefore(chatId, at) {
    if (!Number.isFinite(Number(at))) return null;
    let last = null;
    for (const [id, item] of chat(chatId).seen) if (item.at < Number(at) && (last === null || id > last)) last = id;
    return last;
  }

  function judge(entry, { afterId, notBeforeSec, observedAfterMs, ownIds }) {
    let closingId = null;
    for (const [id, item] of entry.seen) {
      if (id > afterId && item.tick >= observedAfterMs && item.date !== null && item.date >= notBeforeSec
          && (closingId === null || id < closingId)) closingId = id;
    }
    if (closingId === null) return null;
    const missing = [];
    for (let id = afterId + 1; id < closingId && missing.length < 10; id += 1) if (!entry.seen.has(id) && !ownIds.has(id)) missing.push(id);
    return missing.length
      ? { verdict: 'gap', afterId, closingId, missing: missing.slice(0, 10) }
      : { verdict: 'absent', afterId, closingId };
  }

  // 等窗口闭合，最多 timeoutMs。结论只有四种：absent（编号连续，那条没进群）、gap（有空号）、timeout（时限内没有新消息来闭合）、no-anchor。
  function awaitVerdict(chatId, { afterId, notBeforeSec, observedAfterMs = 0, ownIds = [], timeoutMs = 30_000 }) {
    if (!Number.isSafeInteger(afterId)) return Promise.resolve({ verdict: 'no-anchor' });
    const entry = chat(chatId);
    const own = new Set(ownIds.map(Number));
    const query = { afterId, notBeforeSec: Number(notBeforeSec), observedAfterMs, ownIds: own };
    const now = judge(entry, query);
    if (now) return Promise.resolve(now);
    return new Promise(resolve => {
      let timer = null;
      const settle = result => { entry.waiters.delete(waiter); if (timer) clearTimer(timer); resolve(result); };
      const waiter = evicted => {
        const result = evicted ? { verdict: 'no-anchor' } : judge(entry, query);
        if (result) settle(result);
      };
      entry.waiters.add(waiter);
      timer = setTimer(() => settle({ verdict: 'timeout', afterId }), timeoutMs);
      timer?.unref?.();
    });
  }

  return { observe, noteSent, lastKnownBefore, awaitVerdict, beginRequest, anchor, monotonic, serverCutoff };
}

module.exports = { createGroupMessageWitness };

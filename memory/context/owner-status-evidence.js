// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');

// Rows are ordered once per batch; only the four immediately preceding messages
// are needed. Malformed timestamps in externally supplied rows use the legacy
// comparison, which need not be monotonic for a binary search.
function precedingContext(sorted, position, compare, searchable) {
  const sameRow = row => row.key === position.key;
  let rows;
  if (!searchable || !Number.isFinite(position.at)) {
    rows = sorted.filter(row => !sameRow(row) && compare(row, position) < 0).slice(-4);
  } else {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (compare(sorted[mid], position) < 0) lo = mid + 1;
      else hi = mid;
    }
    rows = [];
    for (let index = lo - 1; index >= 0 && rows.length < 4; index--) {
      if (!sameRow(sorted[index])) rows.push(sorted[index]);
    }
    rows.reverse();
  }
  return rows.map(({ who, text }) => ({ who, text }));
}

// 状态卡 spool 的 owner 消息（主人、非 bot、非引用目标）及仅供消歧的上下文。
// 单条群消息里的简称可能被误认成现实活动。附上紧邻的前文供消歧，并且只对本条用户消息提案。
// ring 只在内存里按群留最近 6 句；重启后清空，退回只看主人本句，不影响别的。
function statusOwnerMessages(context, { ownerIds, ring = new Map(), modelUserText = '', nowIso = new Date().toISOString() } = {}) {
  const recentBefore = new Map();
  if (context.isGroup && context.semanticMessages?.length) {
    const chatKey = String(context.chatId ?? '');
    const ordered = context.semanticMessages.filter(m => !String(m.archiveRef || '').endsWith(':reply-target'));
    const rows = new Map((ring.get(chatKey) || []).map(r => [r.key, r]));
    const position = m => {
      const key = String(m.messageId ?? '');
      // The live bridge supplies telegram:<chat>:<numeric message_id>.
      const tail = /(?:^|:)(\d+)$/.exec(key);
      return { at: +new Date(m.sentAt), id: tail ? Number(tail[1]) : 0, key };
    };
    const compare = (a,b) => a.at - b.at || a.id - b.id || a.key.localeCompare(b.key);
    for (const m of ordered) {
      const p = position(m);
      if (!p.key || !Number.isFinite(p.at)) continue;
      const text = String(m.text || '').replace(/\s+/gu, ' ').trim();
      if (!text) { rows.delete(p.key); continue; }
      const who = m.senderId && ownerIds.has(m.senderId) && !m.senderIsBot ? runtimeName('ownerDisplay') : String(m.senderDisplayName || 'unknown');
      rows.set(p.key, {...p, who, text:text.slice(0,160)});
    }
    const sorted = [...rows.values()].sort(compare);
    const searchable = sorted.every(row => Number.isFinite(row.at));
    for (const m of ordered) {
      const p = position(m);
      recentBefore.set(m.messageId, precedingContext(sorted, p, compare, searchable));
    }
    ring.set(chatKey, sorted.slice(-6));
  }
  return context.semanticMessages?.length
    ? context.semanticMessages
      .filter((m) => m.senderId && ownerIds.has(m.senderId) && !m.senderIsBot && String(m.text || '').trim()
        && !String(m.archiveRef || '').endsWith(':reply-target'))
      .map((m) => {
        const target = m.replyToMessageId && context.semanticMessages.find(x => x.messageId === m.replyToMessageId);
        const recent = recentBefore.get(m.messageId);
        const evidenceContext = {
          ...(m.attachmentRefs?.length ? { hasAttachment: true } : {}),
          ...(m.replyToMessageId ? { isReply: true, replyText: String(target?.text || '').slice(0, 300) } : {}),
          ...(recent?.length ? { recent } : {}),
        };
        return { text: m.text, at: new Date(m.sentAt).toISOString(),
          ...(Object.keys(evidenceContext).length ? { evidenceContext } : {}) };
      })
    : (context.trustZone === 'dm' && context.senderId && ownerIds.has(context.senderId)
      ? [{ text: modelUserText, at: nowIso }]
      : []);
}

module.exports = { statusOwnerMessages };

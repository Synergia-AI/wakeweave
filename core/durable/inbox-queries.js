// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 群批因「同群更早的 update 尚未完成」被挡下而挂起（bridge.js generateGroupReplies 的
// GROUP_ORDER_BLOCKED）。旧记录没有 pauseCode，按错误文案兜底识别。
function isGroupOrderBlocked(entry) {
  if (entry?.state !== 'paused') return false;
  if (entry.pauseCode === 'GROUP_ORDER_BLOCKED') return true;
  return /有更早的 durable update 尚未恢复/.test(String(entry.error || ''));
}

class InboxQueries {
  constructor(journal) { this.journal = journal; }
  // 状态行不一定自带 update：早期版本的 mark* 没有回填，链条中断后
  // 后续每一行都跟着丢原文。`updates` Map 是 journal 全量累积的原文索引，
  // 用它兜底可以让这类条目重新可恢复；两处都没有才是真正不可恢复的孤儿。
  withUpdate(entry) {
    if (!entry || entry.update) return entry;
    const update = this.journal.getOriginal(Number(entry.updateId));
    return update ? { ...entry, update } : entry;
  }

  pendingIds({ dueOnly = false, now = Date.now(), includeOperatorPaused = false, includeInflight = false,
    selectUpdate = null } = {}) {
    const headers = includeOperatorPaused
      ? this.journal.headers(['done', 'dead-letter'])
      : this.journal.unfinishedHeaders({ journalOrder: true });
    const ids = [];
    for (const head of headers) {
      const id = Number(head.updateId);
      if (!includeInflight && this.journal.isInflight(id)) continue;
      if (dueOnly && head.nextRetryAt && !(Number(head.nextRetryAt) <= now)) continue;
      const update = head.update || this.journal.getOriginalHeader(id);
      if (update && (!selectUpdate || selectUpdate(update, id))) ids.push(id);
    }
    return ids.sort((a, b) => a - b);
  }

  pendingEntries(options = {}) {
    return this.pendingIds(options).slice(0, options.limit)
      .map(id => this.withUpdate(this.journal.getState(id)));
  }

  pendingMessage(chatId, messageId, { includeInflight = false, numeric = false, headerOnly = false } = {}) {
    const selectUpdate = update => String(update.message?.chat?.id) === String(chatId) && (numeric
      ? Number(update.message?.message_id) === Number(messageId) : update.message?.message_id === messageId);
    const [id] = this.pendingIds({ includeOperatorPaused: true, includeInflight, selectUpdate });
    if (id === undefined) return;
    return headerOnly ? this.journal.getHeader(id) : this.withUpdate(this.journal.getState(id));
  }

  pendingUpdates(options = {}) {
    return this.pendingEntries(options).map((entry) => entry.update);
  }

  isDone(updateId) {
    return ['done', 'dead-letter'].includes(this.journal.getHeader(Number(updateId))?.state);
  }

  getState(updateId) {
    return this.journal.getState(Number(updateId)) || null;
  }

  inspect(updateId) {
    const entry = this.withUpdate(this.journal.getState(Number(updateId)) || null);
    return entry ? structuredClone(entry) : null;
  }

  inventory({ states = null, previewChars = 200 } = {}) {
    const wanted = states == null
      ? null
      : new Set((Array.isArray(states) ? states : [states]).map(String));
    return [...this.journal.headers()]
      .filter((entry) => !wanted || wanted.has(String(entry.state)))
      .sort((left, right) => Number(left.updateId) - Number(right.updateId))
      .map((head) => {
        const entry = this.withUpdate(this.journal.getState(Number(head.updateId)));
        const message = entry.update?.message || entry.update?.edited_message;
        const text = String(message?.text || message?.caption || '');
        return {
          updateId: Number(entry.updateId),
          state: String(entry.state),
          attempts: Number(entry.attempts || 0),
          nextRetryAt: entry.nextRetryAt ?? null,
          chatId: message?.chat?.id == null ? null : String(message.chat.id),
          telegramMessageId: message?.message_id ?? null,
          hasOriginal: Boolean(entry.update),
          recoverable: Boolean(entry.update) && [
            'dead-letter',
            'operator-paused',
            'failed',
            'delivery-unknown',
            'paused',
            'received',
            'processing',
            'group-queued',
          ].includes(String(entry.state)),
          error: entry.error == null ? null : String(entry.error),
          failureMetadata: entry.failureMetadata ? structuredClone(entry.failureMetadata) : null,
          ...(entry.disposition === 'delivery-unknown-held-no-replay' ? {
            disposition: entry.disposition, deliveryOutcome: entry.deliveryOutcome,
            publicationEffectId: entry.publicationEffectId, deliveryKey: entry.deliveryKey,
          } : {}),
          textPreview: text.slice(0, Math.max(0, Number(previewChars) || 0)),
        };
      });
  }

  status() {
    const counts = {};
    let unrecoverableOrphans = 0;
    for (const entry of this.journal.headers()) {
      const state = String(entry.state || 'unknown');
      counts[state] = Number(counts[state] || 0) + 1;
      if (
        state !== 'done'
        && !entry.update
        && !this.journal.hasOriginal(Number(entry.updateId))
      ) unrecoverableOrphans += 1;
    }
    return {
      counts,
      total: this.journal.entryCount(),
      inflight: this.journal.inflightCount(),
      unrecoverableOrphans,
      deadLetters: Number(counts['dead-letter'] || 0),
      operatorPaused: Number(counts['operator-paused'] || 0),
    };
  }

  chatIdForEntry(entry) {
    const message = entry?.update?.message || entry?.update?.edited_message;
    return String(message?.chat?.id ?? `update:${entry?.updateId}`);
  }

  chatIdForUpdate(update) {
    const message = update?.message || update?.edited_message;
    return String(message?.chat?.id ?? `update:${update?.update_id}`);
  }

  dueEntryRunsInOrder(now = Date.now(), selectRun = null, firstOnly = false) {
    const entriesByChat = new Map();
    // A run contains every earlier eligible entry for this chat or stops at
    // its first barrier. Only an unrepresented raw state can then block an
    // order-wait entry; remember its earliest ID instead of rescanning the
    // entire journal (and the growing run) for every parked message.
    const missingEarlierByChat = new Map();
    for (const raw of this.journal.unfinishedHeaders({ journalOrder: true })) {
      const entry = raw.update ? raw : { ...raw, update: this.journal.getOriginalHeader(Number(raw.updateId)) };
      const chatId = this.chatIdForEntry(entry);
      if (!raw.update) {
        const rawChat = this.chatIdForEntry(raw);
        if (!entry.update || rawChat !== chatId) {
          const id = Number(raw.updateId);
          if (id < (missingEarlierByChat.get(rawChat) ?? Infinity)) missingEarlierByChat.set(rawChat, id);
        }
      }
      if (!entry.update) continue;
      if (!entriesByChat.has(chatId)) entriesByChat.set(chatId, []);
      entriesByChat.get(chatId).push(entry);
    }
    const runs = [];
    for (const [chatId, entries] of entriesByChat) {
      entries.sort((a, b) => Number(a.updateId) - Number(b.updateId));
      if (selectRun && !selectRun(entries[0])) continue;
      const run = [];
      for (const entry of entries) {
        // 同 chat 的第一道未到期/inflight 项是顺序屏障；它后面的即使已到期也不能穿透。
        // 只因「前序未完成」而挂起的群消息不看自己的 30 秒到期时间——
        // 挡它的前序一旦完成或已在本轮里，它就该立刻跟着走，让一串被挡下的消息合成
        // 一批交给 batcher，而不是按各自错开的到期时间一条一条补发。
        const orderWaitCleared = isGroupOrderBlocked(entry)
          && !((missingEarlierByChat.get(chatId) ?? Infinity) < Number(entry.updateId));
        if (
          this.journal.isInflight(Number(entry.updateId))
          || (!orderWaitCleared && entry.nextRetryAt && Number(entry.nextRetryAt) > now)
        ) break;
        run.push(this.withUpdate(this.journal.getState(Number(entry.updateId))));
        if (firstOnly) break;
      }
      if (run.length) runs.push(run);
    }
    return runs.sort((left, right) => Number(left[0].updateId) - Number(right[0].updateId));
  }

  dueEntriesInOrder(now = Date.now()) {
    return this.dueEntryRunsInOrder(now, null, true).map((entries) => entries[0]);
  }

  earlierUnfinishedIds(entry) {
    const updateId = Number(entry?.updateId);
    const chatId = this.chatIdForEntry(entry);
    const ids = [];
    for (const other of this.journal.unfinishedHeaders({ journalOrder: true })) {
      const id = Number(other.updateId);
      if (id < updateId && this.chatIdForEntry(other) === chatId) ids.push(id);
    }
    return ids;
  }

  hasEarlierBlockedEntry(update, { ignoreInflight = false } = {}) {
    const updateId = Number(update?.update_id);
    const message = update?.message || update?.edited_message;
    const chatId = String(message?.chat?.id ?? `update:${updateId}`);
    // operator-paused 必须排除，与 dueEntryRunsInOrder 的屏障判定保持同一语义：
    // 它的 nextRetryAt 是 null 永不到期，若算作屏障，同 chat 之后的每条实时消息
    // 都会被这里判「前方有未终结 update」而降级去 retry 兜底路径——消息不丢，
    // 但每条平添最多 1 秒延迟和一行日志，直到有人人工处置那条 paused。
    for (const entry of this.journal.unfinishedHeaders()) {
      const id = Number(entry.updateId);
      if (id >= updateId) break;
      if (id < updateId && this.chatIdForEntry(entry) === chatId
          && (!ignoreInflight || !this.journal.isInflight(id))) return true;
    }
    return false;
  }
}

module.exports = { InboxQueries, isGroupOrderBlocked };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { InboxActivityIndex } = require('../../core/durable/inbox-activity-index');
const { ownerMessageOf } = require('./heartbeat-inbox-message');

function indexActivity(inbox, entry) {
  try { inbox.index(entry); }
  catch (_) { inbox.heartbeatActivityUnavailable = true; }
}

function messageChange(entry, owners, messages, changes) {
  if (!entry.update) return null;
  const id = Number(entry.updateId);
  if (!Number.isSafeInteger(id)) return null;
  const message = ownerMessageOf(entry.update, owners);
  return message || messages.has(id) || changes.has(id) ? { id, message } : null;
}

function applyMessage(messages, { id, message }) {
  if (message) messages.set(id, message);
  else messages.delete(id);
}

function projectInboxActivity(lines, owners, previous) {
  const sealed = previous?.inbox ?? new InboxActivityIndex();
  // 只留主人那几条的原文，别的消息不带出去。
  const messages = previous?.messages ?? new Map();
  const changes = previous ? new Map() : null;
  let offset = previous?.offset ?? 0;
  let readEnd = offset;
  let inbox = sealed;
  let tailMessage = null;
  let parsedTail = false;
  for (const { raw, length = raw.length, offset: start, terminated } of lines) {
    readEnd = start + length + (terminated ? 1 : 0);
    if (terminated) offset = readEnd;
    const line = raw.toString('utf8');
    if (!line.trim()) continue;
    let entry;
    // 最后一段没有换行：能完整解析就是一整行（比如手写的文件），照收；解析不了就是桥正写到一半，留给下一次。
    try { entry = JSON.parse(line); } catch (error) {
      if (!terminated) break;
      throw error;
    }
    if (!terminated) {
      parsedTail = true;
      // 尾行只对本次快照可见。下次从换行边界重读，让追加内容决定这一行的最终含义。
      inbox = Object.assign(new InboxActivityIndex(), sealed, { heartbeatActivities: new Map(sealed.heartbeatActivities) });
    }
    indexActivity(inbox, entry);
    const change = messageChange(entry, owners, messages, changes ?? messages);
    if (!terminated) tailMessage = change;
    else if (change) {
      if (changes) changes.set(change.id, change.message);
      else applyMessage(messages, change);
    }
  }
  return {
    inbox, messages, offset, readEnd, tailMessage, parsedTail,
    commit() {
      if (changes) for (const [id, message] of changes) applyMessage(messages, { id, message });
      return { inbox: sealed, messages, offset };
    },
  };
}

module.exports = { projectInboxActivity };

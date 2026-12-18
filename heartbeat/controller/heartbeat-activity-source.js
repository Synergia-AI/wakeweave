// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { HeartbeatStore } = require('../core/heartbeat-store');
const { readOwnerMessage } = require('./heartbeat-inbox-message');
const { createHeartbeatInboxCursor, inboxVersion } = require('./heartbeat-inbox-cursor');

// One bridge writes; the engine reads without chmod, recovery writes or a poller.
function createHeartbeatActivitySource({ directory, inboxFile = null, ownerIds }) {
  const owners = new Set(ownerIds.map(String));
  const cursor = inboxFile === null ? null : createHeartbeatInboxCursor(inboxFile, owners);
  let version = null, observations = Object.freeze([]);
  const observationsByUpdate = new Map();
  // updateId → 主人那条消息的原文和发出时间（只在收件档模式下有；收件档压缩后太旧的会没有）。
  let ownerMessages = new Map(), tailMessage = null;
  function stamp() {
    if (inboxFile !== null) {
      const stat = fs.statSync(inboxFile);
      if (!stat.isFile()) throw new Error('heartbeat_activity_source_not_file');
      return inboxVersion(stat);
    }
    const directoryStat = fs.statSync(directory);
    if (!directoryStat.isDirectory()) throw new Error('heartbeat_activity_source_not_directory');
    const names = fs.readdirSync(directory).filter(name => /^events\.\d{6}\.jsonl$/.test(name)).sort();
    return JSON.stringify([directoryStat.dev, directoryStat.ino, names.map(name => {
      const stat = fs.statSync(path.join(directory, name));
      return [name, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs];
    })]);
  }
  return { verifyCheckpoint(records, activityRef) {
    if (inboxFile === null) return;
    for (const record of records) {
      const p = observationsByUpdate.get(record.payload.updateId);
      if (!p || p.observedAt !== record.at || activityRef(p.chatId) !== record.payload.chatRef) {
        throw new Error('heartbeat_activity_source_checkpoint_missing');
      }
    }
  }, read() {
    // 桥会持续追加活动记录。读取期间若坚持追赶文件尾，可能一直得不到稳定快照，
    // 就抛「读中变化」，活动源被判成不可用——3 天里翻转 1119 次，整点心跳被跳过、连发的一拍被停掉。
    // 读到一半文件变了不是坏数据，是正常的并发写；重读几次就好，真读不稳再报不可用。
    let lastError = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try { return readOnce(); } catch (error) {
        cursor?.invalidate();
        if (error?.message !== 'heartbeat_activity_source_changed_during_read') throw error;
        lastError = error;
      }
    }
    throw lastError;
  }, recentOwnerMessages(limit = 3) {
    // 最近几条主人的消息（按收到的先后），带原文；取不到原文的 text 为 null，由调用方明说「没取到」。
    return observations.slice(-limit).map(p => {
      const message = tailMessage?.id === p.updateId ? tailMessage.message : ownerMessages.get(p.updateId);
      return { ...p, ...(message ? readOwnerMessage(message) : { text: null, media: null, sentAt: null, messageId: null }) };
    });
  }, reanchor() {
    cursor?.invalidate();
    version = null;
    observations = Object.freeze([]);
    observationsByUpdate.clear();
    ownerMessages = new Map();
    tailMessage = null;
  } };
  function readOnce() {
    const before = stamp();
    if (before === version) return observations;
    let raw, snapshot = null, verified = 0;
    if (inboxFile !== null) {
      snapshot = cursor.read();
      const { inbox } = snapshot;
      if (!inbox.heartbeatActivityReady || inbox.heartbeatActivityUnavailable) throw new Error('heartbeat_activity_source_not_ready');
      // 已验前缀仍在，且本次没有新活动时，直接复用已发布的观察和检查点。
      if (snapshot.extendsObservations && inbox.heartbeatActivities.size === observations.length) {
        acceptSnapshot(snapshot);
        return observations;
      }
      // 已验前缀由游标核过代际，原有条目不会再变，只取、只验新增尾段。换代或重锚定时仍从头逐条比对。
      verified = snapshot.extendsObservations && inbox.heartbeatActivities.size > observations.length ? observations.length : 0;
      raw = inbox.heartbeatActivities.values().drop(verified).map(payload => ({ payload, at: payload.observedAt,
        id: `bridge:heartbeat:owner:${payload.updateId}` })).toArray();
    } else {
      const journal = new HeartbeatStore({ directory, readOnly: true });
      raw = journal.entries({ types: ['bridge_heartbeat_owner_activity'] });
    }
    const added = raw.map(record => {
      const p = record.payload;
      if (!owners.has(String(p.senderId)) || p.senderIsBot !== false || typeof p.chatId !== 'string'
          || !Number.isSafeInteger(p.updateId) || p.updateId < 0 || p.observedAt !== record.at
          || record.id !== `bridge:heartbeat:owner:${p.updateId}`) throw new Error('heartbeat_activity_source_identity_invalid');
      return Object.freeze({ ...p });
    });
    // 收件档是同一个 fd 读到的固定长度，读的中途文件再变也不影响；只有账本目录模式还要前后对一次。
    if (inboxFile === null && before !== stamp()) throw new Error('heartbeat_activity_source_changed_during_read');
    if (!verified && (added.length < observations.length
        || observations.some((p, i) => JSON.stringify(p) !== JSON.stringify(added[i])))) {
      throw new Error('heartbeat_activity_source_rollback');
    }
    const next = verified ? observations.concat(added) : added;
    if (next.length !== observations.length) {
      if (inboxFile !== null) for (const p of verified ? added : next.slice(observations.length)) observationsByUpdate.set(p.updateId, p);
      observations = Object.freeze(next);
    }
    if (snapshot) acceptSnapshot(snapshot);
    else version = before;
    return observations;
  }
  function acceptSnapshot(snapshot) {
    snapshot.commit();
    ownerMessages = snapshot.messages;
    tailMessage = snapshot.tailMessage;
    version = snapshot.version;
  }
}
module.exports = { createHeartbeatActivitySource };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// Shared by the journal writer and the read-only activity snapshot reader.
// No reference to the dispatcher, file writes or publication projections.
class InboxActivityIndex {
  constructor() {
    this.heartbeatActivities = new Map();
    this.heartbeatActivityReady = false;
    this.heartbeatActivityUnavailable = false;
  }

  validate(entry) {
    const payloads = entry.state === 'heartbeat-activity-source-ready' ? entry.heartbeatActivities : [];
    if (!Array.isArray(payloads)) throw new Error('heartbeat_inbox_activity_invalid');
    const seen = new Map();
    for (const p of [...payloads, ...(entry.heartbeatActivity ? [entry.heartbeatActivity] : [])]) {
      if (!p || !Number.isSafeInteger(p.updateId) || p.updateId < 0 || p.senderIsBot !== false
          || typeof p.senderId !== 'string' || !p.senderId || typeof p.chatId !== 'string' || !p.chatId
          || !Number.isSafeInteger(p.observedAt) || p.observedAt < 0) throw new Error('heartbeat_inbox_activity_invalid');
      const prior = seen.get(p.updateId) ?? this.heartbeatActivities.get(p.updateId);
      if (prior && JSON.stringify(prior) !== JSON.stringify(p)) throw new Error('heartbeat_inbox_activity_conflict');
      seen.set(p.updateId, p);
    }
  }

  index(entry) {
    this.validate(entry);
    const payloads = entry.state === 'heartbeat-activity-source-ready' ? entry.heartbeatActivities : [];
    for (const p of [...payloads, ...(entry.heartbeatActivity ? [entry.heartbeatActivity] : [])]) {
      this.heartbeatActivities.set(p.updateId, { ...p });
    }
    if (entry.state === 'heartbeat-activity-source-ready') this.heartbeatActivityReady = true;
  }

}

module.exports = { InboxActivityIndex };

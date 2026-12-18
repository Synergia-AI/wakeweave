// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { DurableInbox: Inbox, writeAtomic } = require('../../core/durable/durable-inbox.js');
const { InboxHeartbeat } = require('./bridge-heartbeat-runtime.cjs');

/** 装配桥的心跳记录，并保留调用方已有的心跳查询和写入方法。 */
class DurableInbox extends Inbox {
  constructor(options) {
    super(options, (append) => new InboxHeartbeat(append));
  }

  get heartbeat() { return this.recordType; }

  get heartbeatActivities() { return this.heartbeat.activity.heartbeatActivities; }
  get heartbeatActivityReady() { return this.heartbeat.activity.heartbeatActivityReady; }
  get heartbeatActivityUnavailable() { return this.heartbeat.activity.heartbeatActivityUnavailable; }
  get heartbeatPublications() { return this.heartbeat.heartbeatPublications; }
  get heartbeatPublicationIds() { return this.heartbeat.heartbeatPublicationIds; }
  get heartbeatPublicationTypes() { return this.heartbeat.heartbeatPublicationTypes; }
  get heartbeatReceiptRecovery() { return this.heartbeat.publications.recovery; }
  copyHeartbeatPublication(id) { return this.heartbeat.publications.copyById(id); }
  get heartbeatPublicationTail() {
    const { length, lastHash } = this.heartbeat.publications;
    return { length, lastHash };
  }
  get heartbeatPublicationReady() { return this.heartbeat.heartbeatPublicationReady; }
  get heartbeatPublicationLegacyPending() { return this.heartbeat.heartbeatPublicationLegacyPending; }
  get heartbeatPublicationReconciliation() { return this.heartbeat.heartbeatPublicationReconciliation; }
  get heartbeatPublicationUnavailable() { return this.heartbeat.heartbeatPublicationUnavailable; }
  get heartbeatPublicationWriteUncertain() { return this.heartbeat.heartbeatPublicationWriteUncertain; }
  get heartbeatPublicationOrigins() { return this.heartbeat.heartbeatPublicationOrigins; }
  get heartbeatPublicationOriginUnavailable() { return this.heartbeat.heartbeatPublicationOriginUnavailable; }
  set heartbeatActivityUnavailable(value) { this.heartbeat.activity.heartbeatActivityUnavailable = value; }
  set heartbeatPublicationWriteUncertain(value) { this.heartbeat.heartbeatPublicationWriteUncertain = value; }

  validateHeartbeatActivity(entry) { return this.heartbeat.activity.validate(entry); }
  _validateHeartbeatActivityEntry(entry) { return this.validateHeartbeatActivity(entry); }
  _indexHeartbeatActivity(entry) { return this.heartbeat.activity.index(entry); }
  _indexHeartbeatPublicationOrigin(entry) { return this.heartbeat.indexHeartbeatPublicationOrigin(entry); }
  _indexHeartbeatPublication(entry) { return this.heartbeat.indexHeartbeatPublication(entry); }
  _validateHeartbeatPublicationScope(entry) { return this.heartbeat.validateHeartbeatPublicationScope(entry); }
  recordHeartbeatPublicationOrigin(plan, ...args) { return this.heartbeat.recordHeartbeatPublicationOrigin(plan, ...args); }
  initializeHeartbeatPublication(records, ...args) { return this.heartbeat.initializeHeartbeatPublication(records, ...args); }
  initializeHeartbeatActivity(activities, ...args) { return this.heartbeat.initializeHeartbeatActivity(activities, ...args); }
  recordHeartbeatActivity(payload, ...args) { return this.heartbeat.recordHeartbeatActivity(payload, ...args); }
}

module.exports = { DurableInbox, writeAtomic };

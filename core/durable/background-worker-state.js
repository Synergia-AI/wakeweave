// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWritePrivate } = require('./compile-journal-io.js');

const EVENT_ACTIVITY_FILE = 'activity.json';
const EVENT_ACTIVITY_UNAVAILABLE = '[event-worker] 活动状态不可发布';
const EVENT_ACTIVITY_RECOVERED = '[event-worker] 活动状态已恢复发布';

function eventActivityWriter(directory, { pid = process.pid, invocation = process.env.INVOCATION_ID ?? null } = {}) {
  const file = path.join(directory, EVENT_ACTIVITY_FILE);
  return state => {
    try {
      atomicWritePrivate(file, JSON.stringify({ pid, invocation, state }) + '\n');
      return 'published';
    } catch {
      // 开始新工作前，至少要能撤掉上一次发布的空闲证据。
      try { fs.unlinkSync(file); } catch (error) {
        if (error.code !== 'ENOENT') {
          try { if (fs.statSync(file).isFile()) return 'unverified'; }
          catch (statError) { if (statError.code !== 'ENOENT') return 'unverified'; }
        }
      }
      return 'unavailable';
    }
  };
}

module.exports = { EVENT_ACTIVITY_FILE, EVENT_ACTIVITY_UNAVAILABLE, EVENT_ACTIVITY_RECOVERED, eventActivityWriter };

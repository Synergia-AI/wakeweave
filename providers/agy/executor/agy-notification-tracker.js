// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

function createAgyNotificationTracker(notify) {
  const notified = new Set();
  const pending = new Map();

  return {
    once(key, text) {
      if (notified.has(key) || pending.has(key)) return;
      const notice = { text };
      pending.set(key, notice);
      void (async () => {
        const receipt = await notify(notice.text);
        await receipt?.durable;
        if (pending.get(key) === notice && receipt !== false) notified.add(key);
      })().catch(() => {}).finally(() => {
        if (pending.get(key) === notice) pending.delete(key);
      });
    },
    reset(key) {
      if (key === undefined) {
        notified.clear();
        pending.clear();
      } else {
        notified.delete(key);
        pending.delete(key);
      }
    },
  };
}

module.exports = { createAgyNotificationTracker };

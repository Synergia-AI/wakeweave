// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const ADMIN_PRINCIPALS = new Set(['admin', 'owner', 'operator', 'hub']);

function fault(status, code, message, extra = {}) {
  const error = new Error(message || code); error.status = status; error.code = code; Object.assign(error, extra); return error;
}

function isAdminPrincipal(principal) {
  return ADMIN_PRINCIPALS.has(String(principal || ''));
}

function assertActorOwned(actorId, who) {
  if (!who?.isolated || isAdminPrincipal(who.principal)) return;
  if (actorId !== who.principal && !actorId.startsWith(`${who.principal}:`)) throw fault(403, 'FORBIDDEN');
}

function createWaiters() {
  const waiters = new Map();
  const wake = (topic) => { const set = waiters.get(topic); if (!set) return; waiters.delete(topic); for (const fn of set) fn(); };
  const waitFor = (topic, ms, signal = null) => new Promise((resolve) => {
    if (!(ms > 0) || signal?.aborted) return resolve(false);
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      waiters.get(topic)?.delete(fn);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(ok);
    };
    const fn = () => finish(true);
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(false), ms);
    timer.unref?.();
    if (!waiters.has(topic)) waiters.set(topic, new Set());
    waiters.get(topic).add(fn);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
  return { wake, waitFor };
}

module.exports = { fault, isAdminPrincipal, assertActorOwned, createWaiters };

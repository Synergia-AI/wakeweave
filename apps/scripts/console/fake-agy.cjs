// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { randomBytes } = require('node:crypto');
const { createAgyPort } = require('../../../services/console/server/agy-port.cjs');

function createFakeAgyPort({ available = true, now = Date.now } = {}) {
  const iso = value => new Date(value).toISOString();
  const accounts = new Map([
    ['acct1', { id: 'acct1', label: 'Demo account 1', usage: null }],
    ['acct2', { id: 'acct2', label: 'Demo account 2', usage: null }],
  ]);
  const sessions = new Map();
  let active = 'acct1';
  let current;

  function update(session) {
    if (!session) return;
    const time = now();
    if (time >= Date.parse(session.expiresAt)) {
      session.state = 'expired';
      session.loginUrl = null;
      session.error = { reason: 'expired' };
      current = undefined;
      return;
    }
    if (time < session.nextAt) return;
    if (session.state === 'starting') {
      session.state = 'awaiting-code';
      session.loginUrl = 'https://accounts.google.com/example';
    }
    if (session.state === 'verifying') {
      session.state = 'done';
      const id = `acct${accounts.size + 1}`;
      accounts.set(id, { id, label: `Demo account ${accounts.size + 1}`, usage: null });
      current = undefined;
    }
  }

  function view(session) {
    return { ok: true, enrollment: structuredClone(session) };
  }

  return createAgyPort((op, payload) => {
    if (!available) return null;
    update(current);
    switch (op) {
      case 'describe_models':
        return { ok: true, agyMain: { accounts: { enabled: true, active, pool: [...accounts.values()] } } };
      case 'begin_agy_enrollment':
        if (current) return { ...view(current), ok: false, error: 'busy' };
        current = { enrollmentId: `e-${randomBytes(8).toString('hex')}`, state: 'starting',
          loginUrl: null, expiresAt: iso(now() + 600_000), error: null, nextAt: now() + 1000 };
        sessions.set(current.enrollmentId, current);
        return view(current);
      case 'set_agy_account': {
        if (!accounts.has(payload.accountId)) return { ok: false, error: '换号没成：这个号不在池里' };
        const previous = active;
        active = payload.accountId;
        return { ok: true, active, previous, unchanged: active === previous };
      }
      case 'refresh_agy_usage':
        accounts.get(active).usage = { at: now(), groups: [{ name: 'Gemini', buckets: [
          { window: '5h', remaining: 0.75, resetAt: now() + 3_600_000 },
          { window: 'weekly', remaining: 0.4, resetAt: now() + 86_400_000 },
        ] }] };
        return { ok: true, usageOk: true };
    }
    const session = sessions.get(payload.enrollmentId);
    if (!session) return { ok: false, error: 'not-found' };
    if (op === 'submit_agy_enrollment_code') {
      if (session.state !== 'awaiting-code') return { ok: false, error: 'wrong-state' };
      session.state = 'verifying';
      session.loginUrl = null;
      session.nextAt = now() + 1000;
    }
    if (op === 'cancel_agy_enrollment' && session === current) {
      session.state = 'cancelled';
      session.loginUrl = null;
      current = undefined;
    }
    return view(session);
  });
}

module.exports = { createFakeAgyPort };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { randomBytes, scryptSync, timingSafeEqual } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { agyRoute, saveAgyStep } = require('../../../services/console/server/agy-routes.cjs');
const { createFakeAgyPort } = require('./fake-agy.cjs');
const exampleNames = Object.freeze({
  owner: 'Demo Owner',
  ownerPronoun: 'they',
  agent: 'Demo Agent',
  agentPronoun: 'I',
  family: 'Demo Group',
  peerA: 'Peer A',
  peerANickname: 'A',
  peerB: 'Peer B',
  peerBNickname: 'B',
  peerC: 'Peer C',
  peerCNickname: 'C',
  agentNickname: 'Agent',
  ownerNickname: 'Owner',
  semanticExcludedAliasA: 'Example A',
  semanticExcludedAliasB: 'Example B',
  agentTitle: 'Guide',
  agentTitleLowercase: 'guide',
  ownerSearchNickname: 'Demo',
  ownerUsername: 'demo_owner',
});

const methods = {
  unauthenticated: [401, 'Login required.'],
  forbidden: [403, 'This session cannot perform that action.'],
  csrf: [403, 'CSRF check failed.'],
  not_found: [404, 'Resource not found.'],
  conflict: [409, 'Revision conflict.'],
  in_use: [409, 'Station in use.'],
  invalid: [422, 'Invalid input.'],
  verify_failed: [422, 'Station verification failed.'],
  rate_limited: [429, 'Try again later.'],
  not_implemented: [501, 'Not implemented.'],
  internal: [500, 'Internal error.'],
};

function reject(code, details) {
  const [status, message] = methods[code];
  throw Object.assign(new Error(message), { status, code, details });
}

const random = () => randomBytes(18).toString('base64url');
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const idleMs = 12 * 60 * 60 * 1000;

function createFakeState({
  slowVerify = 0, verifyFailure = false, needsProbeModel = false, conflict = false,
  rateLimit = false, manualRestart = false, agyFlow = false, now = Date.now,
} = {}) {
  let password;
  let locale = null;
  let botSaved = false;
  let chainsSaved = false;
  let personaSaved = false;
  let setupComplete = false;
  let agyStatus = 'todo';
  const agy = createFakeAgyPort({ now, available: agyFlow });
  let active = 'example';
  let stationRevision = 0;
  let chainRevision = 0;
  let startedAt = null;
  let codeConsumed = false;
  const claimCode = random();
  const claimExpires = now() + 15 * 60 * 1000;
  const sessions = new Map();
  const loginFailures = new Map();
  const packs = new Map([['example', { ...exampleNames }]]);
  const stations = new Map();
  let chains = { main: [], group: { primary: null, fallback: [], slowTimeoutMs: 20000 }, background: [] };

  function sessionFor(id, issueCookie, stage = 'anonymous') {
    const session = sessions.get(id);
    if (session && session.until > now()) {
      session.until = now() + idleMs;
      return session;
    }
    if (session) sessions.delete(id);
    const next = { id: random(), csrfToken: random(), stage, until: now() + idleMs };
    sessions.set(next.id, next);
    issueCookie(next.id);
    return next;
  }

  function replaceSession(session, issueCookie, stage) {
    sessions.delete(session?.id);
    return sessionFor(undefined, issueCookie, stage);
  }

  function setupState() {
    const status = [
      ['telegram', botSaved], ['stations', [...stations.values()].some(item => item.status === 'ok')],
      ['chains', chainsSaved], ['persona', personaSaved], ['agy', agyStatus], ['finish', setupComplete],
    ];
    const steps = status.map(([id, done]) => ({ id, status: typeof done === 'string' ? done : done ? 'done' : 'todo' }));
    return { steps, current: steps.find(step => step.status === 'todo')?.id ?? 'finish' };
  }

  function restart() {
    if (manualRestart) return { restarted: false, instructions: 'Restart the demo engine manually.' };
    startedAt = new Date(now()).toISOString();
    return { restarted: true };
  }

  async function verify(station, probeModel) {
    if (slowVerify) await delay(slowVerify);
    const kind = verifyFailure ? 'auth' : needsProbeModel && !nonempty(probeModel) ? 'needs_probe_model' : null;
    const method = kind ? null : needsProbeModel ? 'tiny-request' : 'models';
    const models = kind ? [] : method === 'models' ? ['demo-small', 'demo-large'] : [probeModel.trim()];
    const verification = {
      ok: !kind, method, models, at: new Date(now()).toISOString(), error: kind ? { kind } : null,
    };
    Object.assign(station, { models, status: kind ? 'failed' : 'ok', verification });
    stations.set(station.id, station);
    stationRevision += 1;
    if (kind === 'needs_probe_model') reject('verify_failed', { needsProbeModel: true });
    return { station, verification };
  }

  function validAddress(value) {
    try {
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) reject('invalid');
      return value.trim().replace(/\/+$/, '');
    } catch {
      reject('invalid');
    }
  }

  function keyEnding(key) {
    if (!nonempty(key)) reject('invalid');
    return key.length > 4 ? `…${key.slice(-4)}` : '';
  }

  function addStation(body) {
    if (!nonempty(body.label)) reject('invalid');
    const label = body.label.trim();
    const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 28);
    const base = slug.length >= 2 ? slug : 'station';
    let id = base;
    for (let suffix = 2; stations.has(id); suffix++) id = `${base}-${suffix}`;
    const station = { id, label, baseUrl: validAddress(body.baseUrl), source: 'library',
      apiStyle: body.apiStyle ?? 'openai-chat', keyHint: keyEnding(body.apiKey) };
    // 先占用编号，慢验证时也不会把并行加站合并到一个站点。
    stations.set(id, { ...station, models: [], status: 'unverified', verification: null });
    return verify(station, body.probeModel);
  }

  function stationAction(method, path, body) {
    const match = /^\/stations\/([a-z0-9-]+)(\/verify)?$/.exec(path);
    if (!match || !stations.has(match[1])) reject('not_found');
    const station = stations.get(match[1]);
    if (method === 'POST' && match[2]) return verify({ ...station }, body.probeModel);
    if (match[2]) reject('not_found');
    if (method === 'PATCH') {
      const next = { ...station };
      if (body.label !== undefined) {
        if (!nonempty(body.label)) reject('invalid');
        next.label = body.label.trim();
      }
      if (body.baseUrl !== undefined) next.baseUrl = validAddress(body.baseUrl);
      if (body.apiKey !== undefined) next.keyHint = keyEnding(body.apiKey);
      if (body.baseUrl !== undefined || body.apiKey !== undefined || body.probeModel !== undefined) {
        return verify(next, body.probeModel);
      }
      stations.set(next.id, next);
      stationRevision += 1;
      return { station: next, verification: next.verification };
    }
    if (method === 'DELETE') {
      const entries = { main: chains.main, group: [chains.group.primary, ...chains.group.fallback],
        background: chains.background };
      const usedBy = Object.keys(entries).filter(name => entries[name].some(entry => entry?.station === station.id));
      if (usedBy.length) reject('in_use', { usedBy });
      stations.delete(station.id);
      stationRevision += 1;
      return undefined;
    }
    reject('not_found');
  }

  function saveChains(body) {
    if (conflict) {
      conflict = false;
      chainRevision += 1;
    }
    if (body.expectedRevision !== chainRevision) reject('conflict');
    const { main, group, background } = body;
    if (!Array.isArray(main) || main.length < 1 || main.length > 8 || !Array.isArray(group?.fallback)
      || !Array.isArray(background) || !Number.isSafeInteger(group.slowTimeoutMs) || group.slowTimeoutMs < 1) {
      reject('invalid');
    }
    const normalize = entries => {
      const seen = new Set();
      return entries.map(entry => {
        const station = stations.get(entry?.station);
        if (station?.status !== 'ok' || !station.models.includes(entry?.model)) reject('invalid');
        const key = JSON.stringify([entry.station, entry.model]);
        if (seen.has(key)) reject('invalid');
        seen.add(key);
        return { station: entry.station, model: entry.model };
      });
    };
    const groupEntries = normalize(group.primary === null ? group.fallback : [group.primary, ...group.fallback]);
    chains = { main: normalize(main), background: normalize(background),
      group: { primary: group.primary === null ? null : groupEntries[0],
        fallback: group.primary === null ? groupEntries : groupEntries.slice(1), slowTimeoutMs: group.slowTimeoutMs } };
    chainRevision += 1;
    chainsSaved = true;
    return { revision: chainRevision };
  }

  function handle({ method, path, body, sessionId, csrf, address, issueCookie }) {
    const action = `${method} ${path}`;
    const session = sessions.get(sessionId);
    const authenticated = session?.until > now() && session.stage === 'authenticated';
    const activeSession = session?.until > now() ? session : undefined;
    if (action === 'GET /session') {
      const current = sessionFor(sessionId, issueCookie);
      const sessionType = authenticated ? 'admin' : current.stage === 'claimed' ? 'claim' : 'guest';
      return { authenticated, sessionType, passwordSet: Boolean(password), setupComplete,
        csrfToken: current.csrfToken, locale };
    }
    if (!['POST /setup/claim', 'POST /auth/login', 'POST /auth/password'].includes(action) && !authenticated) {
      reject('unauthenticated');
    }
    if (method !== 'GET' && (!activeSession || csrf !== activeSession.csrfToken)) reject('csrf');
    if (activeSession) activeSession.until = now() + idleMs;

    switch (action) {
      case 'POST /setup/claim':
        if (password) reject('forbidden');
        if (codeConsumed || now() >= claimExpires || body.code !== claimCode) reject('invalid');
        codeConsumed = true;
        replaceSession(activeSession, issueCookie, 'claimed');
        return undefined;
      case 'POST /auth/password': {
        if (password && !authenticated) reject('unauthenticated');
        if (!password && activeSession.stage !== 'claimed') reject('forbidden');
        if (typeof body.password !== 'string' || body.password.length < 12) reject('invalid');
        if (password && !matchesPassword(body.currentPassword)) reject('invalid');
        const salt = randomBytes(16);
        password = { salt, digest: scryptSync(body.password, salt, 32) };
        replaceSession(activeSession, issueCookie, 'authenticated');
        return undefined;
      }
      case 'POST /auth/login': {
        if (!password) reject('forbidden');
        const previous = loginFailures.get(address);
        if (rateLimit) {
          rateLimit = false;
          loginFailures.set(address, { count: 0, until: now() + 5000 });
          reject('rate_limited', { retryAfterSec: 5 });
        }
        if (previous?.until > now()) {
          reject('rate_limited', { retryAfterSec: Math.ceil((previous.until - now()) / 1000) });
        }
        if (!matchesPassword(body.password)) {
          const count = (previous?.count ?? 0) + 1;
          loginFailures.set(address, { count, until: now() + 1000 * (2 ** Math.min(count - 1, 6)) });
          reject('unauthenticated');
        }
        loginFailures.delete(address);
        replaceSession(activeSession, issueCookie, 'authenticated');
        return undefined;
      }
      case 'POST /auth/logout':
        sessions.delete(sessionId);
        issueCookie('');
        return undefined;
      case 'GET /setup/state': return setupState();
      case 'POST /setup/agy': return saveAgyStep(body, agy, status => {
        if (!setupComplete && agyStatus !== 'done') agyStatus = status;
        return setupState();
      });
      case 'PUT /setup/telegram':
        if (!nonempty(body.botToken) || !/^[0-9]+$/.test(String(body.ownerId ?? ''))) reject('invalid');
        botSaved = true;
        return { bot: { id: 123456, username: 'demo_bridge_bot' } };
      case 'POST /setup/finish':
        if (setupState().steps.some(step => step.id !== 'finish' && step.status === 'todo')) reject('invalid');
        setupComplete = true;
        return restart();
      case 'GET /stations': return { revision: stationRevision, stations: [...stations.values()] };
      case 'POST /stations': return addStation(body);
      case 'GET /chains': return { revision: chainRevision, ...chains };
      case 'PUT /chains': return saveChains(body);
      case 'GET /persona':
        return { active, packs: [...packs.keys()].map(id => ({ id, source: id === 'example' ? id : 'custom' })),
          names: packs.get(active) };
      case 'POST /persona': {
        if (typeof body.id !== 'string' || !/^[a-z0-9-]{2,32}$/.test(body.id)
          || body.fromPack !== 'example' || !body.names || typeof body.names !== 'object') reject('invalid');
        if (packs.has(body.id)) reject('conflict');
        const names = { ...exampleNames };
        for (const [key, value] of Object.entries(body.names)) {
          if (!Object.hasOwn(names, key) || !nonempty(value)) reject('invalid');
          names[key] = value;
        }
        packs.set(body.id, names);
        return undefined;
      }
      case 'PUT /persona/active':
        if (!packs.has(body.id)) reject('not_found');
        active = body.id;
        personaSaved = true;
        return undefined;
      case 'GET /engine/status':
        return { state: startedAt ? 'running' : manualRestart ? 'unknown' : 'stopped',
          since: startedAt, adapter: manualRestart ? 'none' : 'command' };
      case 'GET /memory/status': return { backend: 'local', connection: null };
      case 'POST /engine/restart': return restart();
      case 'PUT /preferences':
        if (!['en', 'zh-CN'].includes(body.locale)) reject('invalid');
        locale = body.locale;
        return undefined;
      default:
        if (path.startsWith('/stations/')) return stationAction(method, path, body);
        if (path === '/agy' || path.startsWith('/agy/')) {
          const endpoint = agyRoute(method, path, agy);
          if (endpoint) return endpoint({ body });
        }
        reject('not_found');
    }
  }

  function matchesPassword(value) {
    return typeof value === 'string' && timingSafeEqual(scryptSync(value, password.salt, 32), password.digest);
  }
  return { claimCode, handle };
}

module.exports = { createFakeState, reject };

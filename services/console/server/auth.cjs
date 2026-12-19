// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } = require('node:crypto');
const { promisify } = require('node:util');
const { readJson, readText, writeJson, writeText } = require('./files.cjs');
const { ConsoleError, invalid } = require('./errors.cjs');

const derive = promisify(scrypt);
const claimLifetime = 15 * 60_000;
const idleLifetime = 12 * 60 * 60_000;
const renewalInterval = 5 * 60_000;
const attemptSweepInterval = 60_000;
const maxAttemptSources = 4096;
const maxParallelLogins = 2;
const cookieName = 'console_session';
const tokenPattern = /^[a-f0-9]{48}$/u;
const randomToken = () => randomBytes(24).toString('hex');
const digest = token => createHash('sha256').update(token).digest('hex');

function matches(expected, supplied) {
  return typeof supplied === 'string' && Buffer.byteLength(supplied) === Buffer.byteLength(expected)
    && timingSafeEqual(Buffer.from(expected), Buffer.from(supplied));
}

function cookie(response, value, secure) {
  response.setHeader('Set-Cookie', `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Strict`
    + (secure ? '; Secure' : '') + (value ? '' : '; Max-Age=0'));
}

function readCookie(header = '') {
  return header.split(';').map(part => part.trim())
    .find(part => part.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1) || '';
}

async function passwordRecord(password) {
  const salt = randomToken();
  return { salt, hash: (await derive(password, salt, 64)).toString('hex') };
}

async function passwordMatches(record, password) {
  if (!record || typeof password !== 'string') return false;
  const actual = (await derive(password, record.salt, 64)).toString('hex');
  return matches(record.hash, actual);
}

function createAuth({ directory, now, setupCode, logError = () => {} }) {
  const authFile = path.join(directory, 'auth.json');
  const codeFile = path.join(directory, 'setup-code');
  const guestKey = randomBytes(32);
  const attempts = new Map();
  const sharedAttempt = { failures: 0, until: 0, pending: false };
  const claimAttempts = new Map();
  const sharedClaimAttempt = { failures: 0, until: 0 };
  let nextAttemptSweep = 0;
  let parallelLogins = 0;
  let state = readJson(authFile, { password: null, sessions: {} });
  let persistedAt = now();
  let renewalPending = false;
  let code = state.password ? '' : readText(codeFile, '').trim();
  let codeExpires = code ? Math.trunc(fs.statSync(codeFile).mtimeMs) + claimLifetime : 0;
  let codeEvent = null;
  if (!state.password && (!code || codeExpires <= now())) {
    const pending = Object.values(state.sessions).some(session => session.type === 'claim' && session.expires > now());
    if (!pending) {
      codeEvent = code ? 'updated' : 'generated';
      code = randomToken();
      writeText(codeFile, code + '\n');
      codeExpires = now() + claimLifetime;
    }
  }
  if (code) setupCode(code, codeEvent);

  function save(next) {
    writeJson(authFile, next);
    state = next;
    persistedAt = now();
    renewalPending = false;
  }

  function signGuest(nonce, expires) {
    return createHmac('sha256', guestKey).update(`${nonce}.${expires}`).digest('hex');
  }

  function guest(value, response, secure, issue) {
    const [nonce, expires, signature, ...extra] = value.split('.');
    if (tokenPattern.test(nonce) && /^\d{1,16}$/u.test(expires) && +expires > now() && !extra.length
        && matches(signGuest(nonce, expires), signature)) {
      return { type: 'guest', csrf: digest(`csrf.${signature}`) };
    }
    if (!issue) return null;
    const fresh = randomToken();
    const deadline = now() + idleLifetime;
    const proof = signGuest(fresh, deadline);
    cookie(response, `${fresh}.${deadline}.${proof}`, secure);
    return { type: 'guest', csrf: digest(`csrf.${proof}`) };
  }

  function activeSessions() {
    return Object.fromEntries(Object.entries(state.sessions).filter(([, session]) => session.expires > now()));
  }

  function newSession(type, response, secure, password = state.password) {
    const value = randomToken();
    const session = { type, csrf: randomToken(), expires: type === 'claim' ? codeExpires : now() + idleLifetime };
    const sessions = password === state.password ? activeSessions() : {};
    sessions[digest(value)] = session;
    save({ password, sessions });
    cookie(response, value, secure);
    return session;
  }

  function resolve(request, response, secure, issue = false) {
    const value = readCookie(request.headers.cookie);
    if (tokenPattern.test(value)) {
      const id = digest(value);
      const session = state.sessions[id];
      if (session?.expires > now()) return { ...session, id };
    }
    return guest(value, response, secure, issue);
  }

  function flush() {
    if (renewalPending) save({ ...state, sessions: activeSessions() });
  }

  function touch(session) {
    if (session?.type !== 'admin') return;
    const current = state.sessions[session.id];
    const time = now();
    if (!current || current.expires <= time) throw new ConsoleError('unauthenticated');
    // 内存中的空闲截止时间每次都更新，退出、改密等状态变更仍立即落盘。
    current.expires = time + idleLifetime;
    renewalPending = true;
    if (time - persistedAt >= renewalInterval) flush();
  }

  function claim({ code: supplied }, response, secure, address = 'unknown') {
    const time = now();
    const key = String(address || 'unknown');
    const entry = claimAttempts.get(key) ?? (claimAttempts.size < maxAttemptSources
      ? { failures: 0, until: 0 } : sharedClaimAttempt);
    if (entry.until > time) {
      throw new ConsoleError('rate_limited', { details: { retryAfterSec: Math.max(1, Math.ceil((entry.until - time) / 1000)) } });
    }
    if (state.password || !code || codeExpires <= time || !matches(code, supplied)) {
      entry.failures++;
      if (entry.failures >= 3) entry.until = time + 1000 * 2 ** Math.min(entry.failures - 2, 9);
      if (entry !== sharedClaimAttempt) claimAttempts.set(key, entry);
      logError(`[console-auth] setup claim rejected source=${key} failures=${entry.failures}`);
      throw new ConsoleError('forbidden');
    }
    if (entry === sharedClaimAttempt) Object.assign(sharedClaimAttempt, { failures: 0, until: 0 });
    else claimAttempts.delete(key);
    // 先落盘作废。即使随后创建会话失败，重启也只会生成新码。
    writeText(codeFile, '');
    code = '';
    newSession('claim', response, secure);
    return {};
  }

  async function setPassword({ password, currentPassword }, session, response, secure) {
    const previous = state.password;
    if ((previous && session?.type !== 'admin') || (!previous && session?.type !== 'claim')) {
      throw new ConsoleError('forbidden');
    }
    if (typeof password !== 'string' || [...password].length < 12) throw invalid('password');
    if (previous && !await passwordMatches(previous, currentPassword)) throw new ConsoleError('forbidden');
    const next = await passwordRecord(password);
    if (state.password !== previous) throw new ConsoleError('conflict');
    if (!activeSessions()[session.id]) throw new ConsoleError('unauthenticated');
    newSession('admin', response, secure, next);
    return {};
  }

  async function login({ password }, address, response, secure) {
    const time = now();
    if (time >= nextAttemptSweep) {
      nextAttemptSweep = time + attemptSweepInterval;
      for (const [key, item] of attempts) {
        if (!item.pending && item.until + idleLifetime <= time) attempts.delete(key);
      }
      if (!sharedAttempt.pending && sharedAttempt.until + idleLifetime <= time) sharedAttempt.failures = 0;
    }
    // 来源太多时，新来源共用退避记录。既有来源继续使用各自的退避。
    const entry = attempts.get(address) ?? (attempts.size < maxAttemptSources
      ? { failures: 0, until: 0, pending: false } : sharedAttempt);
    if (entry.pending || entry.until > time || parallelLogins >= maxParallelLogins) {
      throw new ConsoleError('rate_limited', { details: { retryAfterSec: Math.max(1, Math.ceil((entry.until - time) / 1000)) } });
    }
    entry.pending = true;
    if (entry !== sharedAttempt) attempts.set(address, entry);
    parallelLogins++;
    const previous = state.password;
    try {
      if (await passwordMatches(previous, password) && previous === state.password) {
        if (entry === sharedAttempt) Object.assign(sharedAttempt, { failures: 0, until: 0 });
        else attempts.delete(address);
        newSession('admin', response, secure);
        return {};
      }
      entry.failures++;
      entry.until = now() + 1000 * 2 ** Math.min(entry.failures - 1, 9);
      throw new ConsoleError('unauthenticated');
    } finally {
      entry.pending = false;
      parallelLogins--;
    }
  }

  function logout(session, response, secure) {
    const sessions = activeSessions();
    delete sessions[session.id];
    save({ ...state, sessions });
    cookie(response, '', secure);
    return {};
  }

  return { resolve, touch, flush, claim, setPassword, login, logout, passwordSet: () => Boolean(state.password),
    validCsrf: (session, header) => Boolean(session && matches(session.csrf, header)) };
}

module.exports = { createAuth };

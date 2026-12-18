// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const net = require('node:net');
const readline = require('node:readline');
const { randomBytes } = require('node:crypto');

const WAIT_CODE = 10 * 60_000;
const TOTAL = 15 * 60_000;
const RETENTION = 30 * 60_000;
const ACTIVE = new Set(['starting', 'awaiting-code', 'verifying']);
const STAGES = ['pick-id', 'login-dir', 'login-url', 'code-sent', 'credentials', 'identity', 'enroll', 'pool', 'done'];
const MESSAGES = {
  busy: '另一项加号操作正在进行。',
  'helper-unreachable': '连不上登录小帮手，请检查部署。',
  'login-start-failed': '终端登录启动失败，请检查部署。',
  'login-url-timeout': '等待登录网址超时。',
  'screen-unrecognized': '终端界面未出现完整的登录和交码提示。',
  'code-rejected': '终端未能用这次授权码换取凭据。',
  'credentials-incomplete': '登录凭据不全或账号身份无法核对。',
  'main-account': '登的是大号，大号永远不进池。',
  duplicate: '这个账号已经收录过。',
  'enroll-failed': '凭据未能收进号仓库。',
  'pool-write-failed': '已收号，但号池名单未能写入或读回。',
  'pool-conflict': '号池配置在写入期间被改过，可以重试。',
  'engine-restarted': '引擎已重启，请重新开始。',
  expired: '这次加号已超时。',
  cancelled: '登录连接已断开。',
  internal: '加号出现内部错误。',
};
const ID = /^acct[0-9]{1,28}$/u;
const MASKED_LABEL = /^acct[0-9]{1,28} · [\p{L}\p{N}._%+-]\*{3}[\p{L}\p{N}._%+-]{0,2}@[A-Za-z0-9.-]{1,253}$/u;
const MISSING = /^缺少凭据 (?:\.gemini\/antigravity-cli\/antigravity-oauth-token|\.config\/antigravity\/credential-user-scope)。$/u;

function rpcError(error, message, extra) {
  return { ok: false, error, message, ...extra };
}

function publicView(session) {
  return { ok: true, enrollment: structuredClone(session.view) };
}

function validCode(code) {
  return typeof code === 'string' && code.length <= 8192 && !!code
    && [...code].length <= 4096 && !/[\p{Cc}\p{Cs}]/u.test(code);
}

function loginUrl(value) {
  if (typeof value !== 'string' || !/^https:\/\/accounts\.google\.com\/[^\s\p{Cc}]+$/u.test(value)) return null;
  return value;
}

function helperMessage(reason, message) {
  if (reason === 'credentials-incomplete' && (MISSING.test(message) || message === '交码后等待终端退出超时。')) {
    return message;
  }
  return MESSAGES[reason];
}

function createEnrollmentSessions({ pool, socketPath, fallbackCommand = 'agent-agy-add-account',
  connect = () => net.createConnection(socketPath), now = Date.now, schedule = setTimeout,
  unschedule = clearTimeout, log = () => {} }) {
  const sessions = new Map();
  let current = null;
  const iso = (at = now()) => new Date(at).toISOString();

  function deadline(session, at, run) {
    unschedule(session.timer);
    session.view.expiresAt = iso(at);
    session.timer = schedule(run, Math.max(0, at - now()));
    session.timer?.unref?.();
  }

  function update(session, fields) {
    Object.assign(session.view, fields, { updatedAt: iso() });
    if (session.view.state !== 'awaiting-code') session.view.loginUrl = null;
  }

  function finish(session, state, fields = {}, tellHelper = false) {
    if (!ACTIVE.has(session.view.state)) return;
    current = null;
    update(session, { ...fields, state });
    log(`[enrollment] ${session.view.stage} ${session.view.accountId || '-'}`);
    session.reader?.close();
    const socket = session.socket;
    session.socket = null;
    if (tellHelper && socket?.writable && !socket.connecting) socket.end('{"op":"cancel"}\n');
    else socket?.destroy();
    session.reader = null;
    deadline(session, now() + RETENTION, () => sessions.delete(session.view.enrollmentId));
  }

  function fail(session, reason, message = MESSAGES[reason], screenHint = null, tellHelper = false) {
    const { accountId, stage } = session.view;
    const fallback = accountId ? `${fallbackCommand} ${accountId}` : fallbackCommand;
    finish(session, reason === 'expired' ? 'expired' : 'failed', {
      error: { step: stage, reason, message, screenHint, fallback },
    }, tellHelper);
  }

  function expireIfDue(session) {
    if (now() < Date.parse(session.view.expiresAt)) return;
    if (ACTIVE.has(session.view.state)) fail(session, 'expired', MESSAGES.expired, null, true);
    else {
      unschedule(session.timer);
      sessions.delete(session.view.enrollmentId);
    }
  }

  function onStage(session, event) {
    const { view } = session;
    const order = STAGES.indexOf(event.stage);
    if (order < STAGES.indexOf(view.stage) || order > STAGES.indexOf('enroll')
        || !ID.test(event.accountId || '') || (view.accountId && view.accountId !== event.accountId)
        || (view.state === 'awaiting-code') || (event.stage === 'code-sent' && !session.codeSent)) {
      return fail(session, 'internal');
    }
    update(session, { stage: event.stage, accountId: event.accountId, resumed: event.resumed === true,
      ...(order >= STAGES.indexOf('code-sent') ? { state: 'verifying' } : {}) });
  }

  function onResult(session, event) {
    const { view } = session;
    if (event.ok === false) {
      const reason = Object.hasOwn(MESSAGES, event.reason) ? event.reason : 'internal';
      if (STAGES.includes(event.step) && STAGES.indexOf(event.step) <= STAGES.indexOf('enroll')) {
        update(session, { stage: event.step });
      }
      const hint = Array.isArray(event.screenHint) ? event.screenHint
        .filter((line) => typeof line === 'string').slice(0, 12).map((line) => line.slice(0, 240)) : null;
      return fail(session, reason, helperMessage(reason, event.message), hint);
    }
    if (event.ok !== true || view.stage !== 'enroll' || !view.label
        || view.label !== event.label || view.accountId !== event.accountId) return fail(session, 'internal');
    update(session, { stage: 'pool', state: 'verifying' });
    try {
      const position = pool.add(view.accountId, view.label);
      finish(session, 'done', { stage: 'done', position });
    } catch (error) {
      fail(session, error?.code === 'CONFIG_CONFLICT' ? 'pool-conflict' : 'pool-write-failed');
    }
  }

  function onLine(session, line) {
    expireIfDue(session);
    if (!ACTIVE.has(session.view.state)) return;
    let event;
    try { event = JSON.parse(line); } catch { return fail(session, 'internal'); }
    const { view } = session;
    switch (event?.event) {
      case 'stage': return onStage(session, event);
      case 'login-url': {
        const url = loginUrl(event.url);
        if (!url || view.stage !== 'login-url' || view.state !== 'starting') return fail(session, 'internal');
        update(session, { state: 'awaiting-code', loginUrl: url });
        deadline(session, now() + WAIT_CODE, () => fail(session, 'expired', MESSAGES.expired, null, true));
        return;
      }
      case 'identity':
        if (view.stage !== 'identity' || !MASKED_LABEL.test(event.label)
            || !event.label.startsWith(`${view.accountId} · `)) return fail(session, 'internal');
        update(session, { label: event.label });
        return;
      case 'result': return onResult(session, event);
      default: return fail(session, 'internal');
    }
  }

  function attach(session, poolIds) {
    try {
      const socket = connect();
      session.socket = socket;
      session.reader = readline.createInterface({ input: socket, crlfDelay: Infinity });
      session.reader.on('line', (line) => {
        try { onLine(session, line); } catch { fail(session, 'internal'); }
      });
      session.reader.on('error', () => {});
      socket.once('connect', () => {
        session.connected = true;
        try { socket.write(`${JSON.stringify({ v: 1, op: 'begin', poolIds })}\n`); }
        catch { fail(session, 'helper-unreachable'); }
      });
      socket.on('error', () => {
        if (!session.connected) fail(session, 'helper-unreachable');
      });
      socket.once('close', () => {
        if (session.connected) finish(session, 'cancelled');
        else fail(session, 'helper-unreachable');
      });
    } catch {
      fail(session, 'helper-unreachable');
    }
  }

  function begin() {
    if (current) expireIfDue(current);
    if (current) return rpcError('busy', MESSAGES.busy, { enrollment: publicView(current).enrollment });
    let poolIds;
    try { poolIds = pool.ids(); } catch { return rpcError('pool-write-failed', '配置里的 agy 号池未启用或名单无效。'); }
    const started = now();
    const enrollmentId = `e-${randomBytes(8).toString('hex')}`;
    const session = { codeSent: false, connected: false, socket: null, reader: null, timer: null, started,
      view: { enrollmentId, state: 'starting', stage: 'pick-id', accountId: null, label: null,
        loginUrl: null, position: null, resumed: false, startedAt: iso(started), updatedAt: iso(started),
        expiresAt: iso(started + TOTAL), error: null } };
    current = session;
    sessions.set(enrollmentId, session);
    deadline(session, started + TOTAL, () => fail(session, 'expired', MESSAGES.expired, null, true));
    attach(session, poolIds);
    return publicView(session);
  }

  function find(id) {
    const session = sessions.get(id);
    if (session) expireIfDue(session);
    return sessions.get(id);
  }

  function missing() { return rpcError('not-found', '找不到这次加号，可能已过期或引擎已重启。'); }

  return {
    begin,
    read(id) {
      const session = find(id);
      return session ? publicView(session) : missing();
    },
    submit(id, value) {
      const session = find(id);
      if (!session) return missing();
      if (session.view.state !== 'awaiting-code') return rpcError('wrong-state', '当前没有在等授权码。');
      const code = typeof value === 'string' ? value.trim() : null;
      if (!validCode(code)) return rpcError('bad-code', '授权码需为 1–4096 个字符，且不能含控制字符。');
      session.codeSent = true;
      update(session, { state: 'verifying', stage: 'code-sent' });
      deadline(session, session.started + TOTAL, () => fail(session, 'expired', MESSAGES.expired, null, true));
      try { session.socket.write(`${JSON.stringify({ op: 'code', code })}\n`); }
      catch { finish(session, 'cancelled'); }
      return publicView(session);
    },
    cancel(id) {
      const session = find(id);
      if (!session) return missing();
      finish(session, 'cancelled', {}, true);
      return publicView(session);
    },
    close() {
      if (current) finish(current, 'cancelled', {}, true);
      for (const session of sessions.values()) unschedule(session.timer);
      sessions.clear();
    },
  };
}

module.exports = { createEnrollmentSessions };

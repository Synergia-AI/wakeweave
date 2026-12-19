// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');
const { fault } = require('./fault.cjs');

const MAX_BODY_BYTES = 256 * 1024;

function constantTimeEquals(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function loadTokens({ tokenFile, tokensFile }) {
  if (tokensFile) {
    if (!fs.existsSync(tokensFile)) throw new Error(`COORD_TOKENS_FILE 不存在：${tokensFile}`);
    const st = fs.statSync(tokensFile);
    if (!st.isFile()) throw new Error(`COORD_TOKENS_FILE 不是普通文件：${tokensFile}`);
    if ((st.mode & 0o077) !== 0) throw new Error(`COORD_TOKENS_FILE 权限过宽（需 0600）：${tokensFile}`);
    const parsed = JSON.parse(fs.readFileSync(tokensFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('COORD_TOKENS_FILE 须为 JSON 对象');
    const entries = Object.entries(parsed);
    if (!entries.length) throw new Error('COORD_TOKENS_FILE 不能为空对象');
    const seenSecrets = new Set();
    const tokensByPrincipal = {};
    for (const [principal, secret] of entries) {
      if (!/^[a-z][a-z0-9_-]{0,31}$/.test(principal)) throw new Error(`非法 principal：${principal}`);
      const clean = String(secret || '').trim();
      if (clean.length < 32) throw new Error(`principal ${principal} token 长度不足 32`);
      if (seenSecrets.has(clean)) throw new Error(`principal ${principal} 与其他成员共用相同 token`);
      seenSecrets.add(clean);
      tokensByPrincipal[principal] = clean;
    }
    return { token: null, tokensByPrincipal };
  }
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  if (token.length < 32) throw new Error('coord token too short');
  return { token, tokensByPrincipal: null };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (fn, value) => { if (settled) return; settled = true; fn(value); };
    req.on('data', (c) => {
      if (settled) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        req.pause();
        finish(reject, fault(413, 'BODY_TOO_LARGE'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (settled) return;
      if (!chunks.length) return finish(resolve, {});
      try { finish(resolve, JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (_) { finish(reject, fault(400, 'INVALID_JSON')); }
    });
    req.on('error', (err) => finish(reject, err));
  });
}

function createCoordServer({ service, token = null, tokensByPrincipal = null, log = () => {} }) {
  const isolatedEntries = tokensByPrincipal
    ? Object.entries(tokensByPrincipal).map(([principal, secret]) => [principal, `Bearer ${secret}`])
    : null;
  const expected = token ? `Bearer ${token}` : null;
  const authenticate = (req) => {
    const supplied = String(req.headers.authorization || '');
    const host = String(req.headers['x-coord-host'] || '').slice(0, 32) || null;
    if (isolatedEntries) {
      let matched = null;
      for (const [principal, exp] of isolatedEntries) {
        if (constantTimeEquals(supplied, exp)) matched = principal;
      }
      if (!matched) return null;
      return { principal: matched, host, isolated: true };
    }
    if (!expected || !constantTimeEquals(supplied, expected)) return null;
    return { principal: String(req.headers['x-coord-principal'] || '').slice(0, 32) || null, host, isolated: false };
  };
  const routes = [
    ['GET', /^\/v1\/health$/, () => service.health()],
    ['GET', /^\/v1\/audit$/, (_m, q, _b, who) => service.audits(q, who)],
    ['GET', /^\/v1\/flow$/, (_m, q, _b, _w, sig) => service.flowWait(q, sig)],
    ['GET', /^\/v1\/flow\/limit\/(-?\d+)$/, (m) => service.flowLimit(m[1])],
    ['POST', /^\/v1\/flow\/command$/, (_m, _q, b, who) => service.flowCommand(b, who)],
    ['GET', /^\/v1\/flow\/ack$/, () => service.ackRecoverable()],
    ['GET', /^\/v1\/flow\/ack\/([a-f0-9]{64})$/, (m) => service.ackGet(m[1])],
    ['PUT', /^\/v1\/flow\/ack\/([a-f0-9]{64})\/text$/, (m, _q, b, who) => service.ackSetText(m[1], b, who)],
    ['POST', /^\/v1\/flow\/ack\/([a-f0-9]{64})\/claim$/, (m, _q, b, who) => service.ackClaim(m[1], b, who)],
    ['POST', /^\/v1\/flow\/ack\/([a-f0-9]{64})\/renew$/, (m, _q, b, who) => service.ackRenew(m[1], b, who)],
    ['POST', /^\/v1\/flow\/ack\/([a-f0-9]{64})\/complete$/, (m, _q, b, who) => service.ackComplete(m[1], b, who)],
    ['POST', /^\/v1\/flow\/ack\/([a-f0-9]{64})\/fail$/, (m, _q, b, who) => service.ackFail(m[1], b, who)],
    ['GET', /^\/v1\/ratelimit\/(-?\d+)$/, (m) => service.rateGet(m[1])],
    ['POST', /^\/v1\/ratelimit\/(-?\d+)\/acquire$/, (m, _q, b, who, sig) => service.rateAcquire(m[1], b, who, sig)],
    ['POST', /^\/v1\/ratelimit\/(-?\d+)\/renew$/, (m, _q, b, who) => service.rateRenew(m[1], b, who)],
    ['POST', /^\/v1\/ratelimit\/(-?\d+)\/sent$/, (m, _q, b, who) => service.rateSent(m[1], b, who)],
    ['POST', /^\/v1\/ratelimit\/(-?\d+)\/release$/, (m, _q, b, who) => service.rateRelease(m[1], b, who)],
    ['GET', /^\/v1\/migration$/, () => service.migrationList()],
    ['POST', /^\/v1\/migration$/, (_m, _q, b, who) => service.migrationRecord(b, who)],
    ['POST', /^\/v1\/migration\/(-?\d+->-?\d+)\/claim$/, (m, _q, b, who) => service.migrationClaim(m[1], b, who)],
    ['POST', /^\/v1\/migration\/(-?\d+->-?\d+)\/delivered$/, (m, _q, b, who) => service.migrationDelivered(m[1], b, who)],
    ['POST', /^\/v1\/migration\/(-?\d+->-?\d+)\/fail$/, (m, _q, b, who) => service.migrationFail(m[1], b, who)],
    ['POST', /^\/v1\/migration\/(-?\d+->-?\d+)\/release$/, (m, _q, b, who) => service.migrationRelease(m[1], b, who)],
    ['GET', /^\/v1\/control\/([a-z][a-z0-9-]*)\/commands$/, (m, q, _b, who, sig) => service.controlPoll(m[1], q, who, sig)],
    ['POST', /^\/v1\/control\/([a-z][a-z0-9-]*)\/commands$/, (m, _q, b, who) => service.controlIssue(m[1], b, who)],
    ['GET', /^\/v1\/control\/([a-z][a-z0-9-]*)\/latest$/, (m, q, _b, who) => service.controlLatest(m[1], q, who)],
    ['GET', /^\/v1\/control\/commands\/(\d+)$/, (m, q, _b, who, sig) => service.controlGet(m[1], q, who, sig)],
    ['POST', /^\/v1\/control\/commands\/(\d+)\/receipt$/, (m, _q, b, who) => service.controlReceipt(m[1], b, who)],
  ];
  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    const ac = new AbortController();
    let longPoll = /[?&](?:waitMs|wait|timeoutMs)=\d*[1-9]/.test(req.url || '');
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    const send = (status, payload, closeConn = false) => {
      if (res.writableEnded || res.destroyed) return;
      const body = JSON.stringify(payload);
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
        ...(closeConn ? { Connection: 'close' } : {}),
      });
      res.end(body, () => { if (closeConn) req.destroy(); });
    };
    try {
      const who = authenticate(req);
      if (!who) return send(401, { error: { code: 'UNAUTHORIZED' } });
      const url = new URL(req.url, 'http://coord.local');
      let pathname; try { pathname = decodeURIComponent(url.pathname); } catch (_) { return send(400, { error: { code: 'BAD_PATH' } }); }
      for (const [method, pattern, handler] of routes) {
        const m = pattern.exec(pathname);
        if (!m || method !== req.method) continue;
        const body = method === 'GET' ? {} : await readBody(req);
        if (Number(body?.waitMs) > 0) longPoll = true;
        const result = await handler(m, url.searchParams, body, who, ac.signal);
        if (ac.signal.aborted) return;
        return send(200, result);
      }
      return send(404, { error: { code: 'NOT_FOUND' } });
    } catch (error) {
      const status = error.status || 500;
      if (status === 413) return send(413, { error: { code: 'BODY_TOO_LARGE', message: '请求体过大' } }, true);
      if (ac.signal.aborted) return;
      if (status >= 500) log(`[coord] ${req.method} -> ${status}`);
      return send(status, { error: { code: status >= 500 ? 'INTERNAL' : error.code || 'BAD_REQUEST', message: '协调请求失败', ...(error.holder !== undefined ? { holder: error.holder } : {}) } });
    } finally {
      if (!longPoll && Date.now() - started > 5000) log(`[coord] slow ${req.method} ${Date.now() - started}ms`);
    }
  });
  server.keepAliveTimeout = 65000;
  return server;
}

module.exports = { createCoordServer, loadTokens };

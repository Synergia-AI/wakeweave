// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { fault } = require('./fault.cjs');

const MAX_BODY_BYTES = 256 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY_BYTES) { reject(fault(413, 'BODY_TOO_LARGE')); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => { if (!chunks.length) return resolve({}); try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (_) { reject(fault(400, 'INVALID_JSON')); } });
    req.on('error', reject);
  });
}

function createCoordServer({ service, token, log = () => {} }) {
  const expected = `Bearer ${token}`;
  const routes = [
    ['GET', /^\/v1\/health$/, () => service.health()],
    ['GET', /^\/v1\/audit$/, (_m, q) => service.audits(q)],
    ['GET', /^\/v1\/flow$/, (_m, q) => service.flowWait(q)],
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
    ['POST', /^\/v1\/ratelimit\/(-?\d+)\/acquire$/, (m, _q, b, who) => service.rateAcquire(m[1], b, who)],
    ['POST', /^\/v1\/ratelimit\/(-?\d+)\/renew$/, (m, _q, b, who) => service.rateRenew(m[1], b, who)],
    ['POST', /^\/v1\/ratelimit\/(-?\d+)\/sent$/, (m, _q, b, who) => service.rateSent(m[1], b, who)],
    ['POST', /^\/v1\/ratelimit\/(-?\d+)\/release$/, (m, _q, b, who) => service.rateRelease(m[1], b, who)],
    ['GET', /^\/v1\/migration$/, () => service.migrationList()],
    ['POST', /^\/v1\/migration$/, (_m, _q, b, who) => service.migrationRecord(b, who)],
    ['POST', /^\/v1\/migration\/(-?\d+->-?\d+)\/claim$/, (m, _q, b, who) => service.migrationClaim(m[1], b, who)],
    ['POST', /^\/v1\/migration\/(-?\d+->-?\d+)\/delivered$/, (m, _q, b, who) => service.migrationDelivered(m[1], b, who)],
    ['POST', /^\/v1\/migration\/(-?\d+->-?\d+)\/fail$/, (m, _q, b, who) => service.migrationFail(m[1], b, who)],
    ['POST', /^\/v1\/migration\/(-?\d+->-?\d+)\/release$/, (m, _q, b, who) => service.migrationRelease(m[1], b, who)],
    ['GET', /^\/v1\/control\/([a-z][a-z0-9-]*)\/commands$/, (m, q) => service.controlPoll(m[1], q)],
    ['POST', /^\/v1\/control\/([a-z][a-z0-9-]*)\/commands$/, (m, _q, b, who) => service.controlIssue(m[1], b, who)],
    ['GET', /^\/v1\/control\/([a-z][a-z0-9-]*)\/latest$/, (m, q) => service.controlLatest(m[1], q)],
    ['GET', /^\/v1\/control\/commands\/(\d+)$/, (m, q) => service.controlGet(m[1], q)],
    ['POST', /^\/v1\/control\/commands\/(\d+)\/receipt$/, (m, _q, b, who) => service.controlReceipt(m[1], b, who)],
  ];
  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    const send = (status, payload) => { const body = JSON.stringify(payload); res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' }); res.end(body); };
    try {
      const supplied = String(req.headers.authorization || '');
      if (supplied.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) return send(401, { error: { code: 'UNAUTHORIZED' } });
      const url = new URL(req.url, 'http://coord.local');
      let pathname; try { pathname = decodeURIComponent(url.pathname); } catch (_) { return send(400, { error: { code: 'BAD_PATH' } }); }
      const who = { principal: String(req.headers['x-coord-principal'] || '').slice(0, 32) || null, host: String(req.headers['x-coord-host'] || '').slice(0, 32) || null };
      for (const [method, pattern, handler] of routes) {
        const m = pattern.exec(pathname);
        if (!m || method !== req.method) continue;
        const body = method === 'GET' ? {} : await readBody(req);
        const result = await handler(m, url.searchParams, body, who);
        return send(200, result);
      }
      return send(404, { error: { code: 'NOT_FOUND' } });
    } catch (error) {
      const status = error.status || 500;
      if (status >= 500) log(`[coord] ${req.method} -> ${status}`);
      return send(status, { error: { code: status >= 500 ? 'INTERNAL' : error.code || 'BAD_REQUEST', message: '协调请求失败', ...(error.holder !== undefined ? { holder: error.holder } : {}) } });
    } finally {
      // 长轮询按设计可等待二十五秒，按普通慢请求阈值记录会淹没实际慢请求。
      const longPoll = /[?&](?:waitMs|wait|timeoutMs)=\d*[1-9]/.test(req.url || '');
      if (!longPoll && Date.now() - started > 5000) log(`[coord] slow ${req.method} ${Date.now() - started}ms`);
    }
  });
  server.keepAliveTimeout = 65000;
  return server;
}

module.exports = { createCoordServer };

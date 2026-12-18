// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { codeRoot } = require('../../../core/config/deploy-root.js');
const { createFakeState, reject } = require('./fake-console-state.cjs');

const webRoot = path.join(codeRoot(), 'services', 'console', 'web');
const maxBody = 64 * 1024;
const types = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
};

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= maxBody) chunks.push(chunk);
  }
  if (size > maxBody) reject('invalid');
  if (!size) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // 解析器报错可能包含请求片段，统一返回固定错误。
  }
  reject('invalid');
}

function sendJson(res, status, body) {
  res.statusCode = status;
  if (body === undefined) {
    res.end();
    return;
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

async function serveFile(method, pathname, res) {
  if (!['GET', 'HEAD'].includes(method) || pathname.includes('\\') || pathname.includes('\0')
    || pathname.split('/').some(segment => segment === '..' || segment === '.')) reject('not_found');
  const file = path.resolve(webRoot, `.${pathname === '/' ? '/index.html' : pathname}`);
  const type = types[path.extname(file)];
  if (!file.startsWith(webRoot + path.sep) || !type) reject('not_found');
  let actual;
  try {
    actual = await fs.realpath(file);
  } catch {
    reject('not_found');
  }
  if (!actual.startsWith(webRoot + path.sep)) reject('not_found');
  const content = await fs.readFile(actual);
  res.setHeader('Content-Type', `${type}; charset=utf-8`);
  res.setHeader('Content-Length', content.length);
  res.end(method === 'HEAD' ? undefined : content);
}

function createFakeApi(options) {
  const state = createFakeState(options);
  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'self'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cache-Control', 'no-store');

    try {
      let pathname;
      try {
        pathname = decodeURIComponent(req.url.split('?')[0]);
      } catch {
        reject('not_found');
      }
      if (!pathname.startsWith('/api/v1/')) {
        await serveFile(req.method, pathname, res);
        return;
      }
      const body = await readBody(req);
      const sessionId = req.headers.cookie?.match(/(?:^|;\s*)console_session=([\w-]+)/)?.[1];
      const issueCookie = id => {
        const secure = req.socket.encrypted ? '; Secure' : '';
        const expiry = id ? '' : '; Max-Age=0';
        res.setHeader('Set-Cookie', `console_session=${id}; HttpOnly; SameSite=Strict; Path=/${secure}${expiry}`);
      };
      const payload = await state.handle({
        path: pathname.slice('/api/v1'.length), method: req.method, body, sessionId, issueCookie,
        csrf: req.headers['x-console-csrf'], address: req.socket.remoteAddress,
      });
      sendJson(res, payload === undefined ? 204 : 200, payload);
    } catch (error) {
      sendJson(res, error.status ?? 500, error.body ?? { error: {
        code: error.code && error.status ? error.code : 'internal',
        message: error.status ? error.message : 'Internal error.',
        details: error.details,
      } });
    }
  });
  return { server, claimCode: state.claimCode };
}

if (require.main === module) {
  const { values } = parseArgs({ options: {
    port: { type: 'string', default: '8787' },
    'slow-verify': { type: 'boolean' },
    'verify-failure': { type: 'boolean' },
    'needs-probe-model': { type: 'boolean' },
    conflict: { type: 'boolean' },
    'rate-limit': { type: 'boolean' },
    'manual-restart': { type: 'boolean' },
    'agy-flow': { type: 'boolean' },
  } });
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('端口须为 0–65535 的整数。');
    process.exitCode = 1;
  } else {
    const { server, claimCode } = createFakeApi({
      slowVerify: values['slow-verify'] ? 1800 : 0, verifyFailure: values['verify-failure'],
      needsProbeModel: values['needs-probe-model'], conflict: values.conflict,
      rateLimit: values['rate-limit'], manualRestart: values['manual-restart'], agyFlow: values['agy-flow'],
    });
    server.on('error', error => {
      console.error(`假后端无法监听（${error.code}）。`);
      process.exitCode = 1;
    });
    server.listen(port, '127.0.0.1', () => {
      console.log(`假后端：http://127.0.0.1:${server.address().port}/`);
      console.log(`领取码：${claimCode}`);
    });
  }
}

module.exports = { createFakeApi };

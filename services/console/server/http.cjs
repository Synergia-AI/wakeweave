// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { DeploymentConfigError } = require('../../../core/config/deployment-json.cjs');

const fs = require('node:fs/promises');
const path = require('node:path');
const { TextDecoder } = require('node:util');
const { ConsoleError, invalid } = require('./errors.cjs');

const limit = 64 * 1024;
const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function requestPath(raw) {
  let pathname;
  try {
    pathname = decodeURIComponent(raw.split('?', 1)[0]);
  } catch {
    throw invalid();
  }
  if (!pathname.startsWith('/') || pathname.startsWith('//') || /[\\\x00-\x1f\x7f]/u.test(pathname)
      || pathname.split('/').some(part => part === '..' || part === '.')) {
    throw new ConsoleError('not_found');
  }
  return pathname;
}

function readBody(request, response, parse = JSON.parse) {
  function overflow() {
    response.setHeader('Connection', 'close');
    return invalid();
  }
  if (Number(request.headers['content-length']) > limit) throw overflow();
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    function collect(chunk) {
      size += chunk.length;
      if (size > limit) {
        request.off('data', collect);
        reject(overflow());
        return;
      }
      chunks.push(chunk);
    }
    request.on('data', collect);
    request.once('error', () => reject(invalid()));
    request.once('end', () => {
      if (!size) return resolve({});
      try {
        const utf8 = new TextDecoder('utf-8', { fatal: true });
        const value = parse(utf8.decode(Buffer.concat(chunks)));
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
        resolve(value);
      } catch {
        reject(invalid());
      }
    });
  });
}

async function staticFile(root, pathname, request, response) {
  if (request.method !== 'GET' && request.method !== 'HEAD') throw new ConsoleError('not_found');
  try {
    const name = pathname === '/' ? '/index.html' : pathname;
    const file = await fs.realpath(path.join(root, name));
    const relative = path.relative(root, file);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep)
        || path.isAbsolute(relative)) throw new ConsoleError('not_found');
    const info = await fs.stat(file);
    if (!info.isFile()) throw new ConsoleError('not_found');
    response.setHeader('Content-Type', contentTypes[path.extname(file)] || 'application/octet-stream');
    response.end(request.method === 'HEAD' ? undefined : await fs.readFile(file));
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw new ConsoleError('not_found');
    throw error;
  }
}

function json(response, body, status) {
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.end(JSON.stringify(body));
}

function createHttpHandler({ webRoot, dispatch, auth, requestOrigin, redact, logError }) {
  return async (request, response) => {
    response.setHeader('Content-Security-Policy', "default-src 'self'");
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Cache-Control', 'no-store');

    try {
      const host = requestOrigin.acceptedHost(request);
      if (!host) throw new ConsoleError('forbidden');
      const pathname = requestPath(request.url);
      if (!pathname.startsWith('/api/v1/')) {
        await staticFile(webRoot, pathname, request, response);
        return;
      }
      const routePath = pathname.slice('/api/v1'.length);
      const issue = request.method === 'GET' && routePath === '/session';
      const connection = requestOrigin.connection(request);
      const write = !['GET', 'HEAD', 'OPTIONS'].includes(request.method);
      if (write && !requestOrigin.acceptsOrigin(request.headers.origin, host, connection.secure)) {
        throw new ConsoleError('csrf');
      }
      const session = auth.resolve(request, response, connection.secure, issue);
      if (write && !auth.validCsrf(session, request.headers['x-console-csrf'])) throw new ConsoleError('csrf');
      const endpoint = dispatch(request.method, routePath, session);
      const body = write ? await readBody(request, response, endpoint.parseBody) : {};
      auth.touch(session);
      const result = await endpoint({ body, session, request, response, connection });
      json(response, redact(result ?? {}), 200);
    } catch (error) {
      request.resume();
      const failure = error instanceof DeploymentConfigError
        ? new ConsoleError('config_invalid', { field: error.field, details: { position: error.position } })
        : error instanceof ConsoleError ? error : new ConsoleError('internal');
      if (failure.status === 500) logError('请求处理失败。');
      if (!response.destroyed) json(response, redact(failure.body), failure.status);
    }
  };
}

module.exports = { createHttpHandler };

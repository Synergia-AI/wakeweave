// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const http = require('node:http');
const { Readable } = require('node:stream');
const { once } = require('node:events');

async function createConsoleClient(t, server, { useLoopback = process.env.CONSOLE_TEST_HTTP === '1' } = {}) {
  // 受限环境直接调用已注册的 HTTP 请求处理器。宿主可选用完整的回环 HTTP。
  let port;
  if (useLoopback) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    port = server.address().port;
    t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  }
  let cookie;
  let csrf;
  const output = [];

  function request(method, url, { headers = {}, chunks = [], address = '127.0.0.1', encrypted = false }) {
    return new Promise((resolve, reject) => {
      if (port) {
        const req = http.request({ host: '127.0.0.1', port, method, path: url, headers, agent: false }, res => {
          const bytes = [];
          res.on('data', value => bytes.push(value));
          res.once('error', reject);
          res.once('end', () => resolve({ status: res.statusCode, headers: res.headers,
            text: Buffer.concat(bytes).toString('utf8') }));
        });
        req.once('error', reject);
        for (const chunk of chunks) req.write(chunk);
        req.end();
        return;
      }
      const req = Object.assign(Readable.from(chunks.map(chunk => Buffer.from(chunk))), {
        method, url, headers, socket: { remoteAddress: address, encrypted },
      });
      const responseHeaders = {};
      const res = {
        statusCode: 200,
        setHeader(name, value) { responseHeaders[name.toLowerCase()] = value; },
        end(bytes) { resolve({ status: this.statusCode, headers: responseHeaders, text: bytes?.toString() ?? '' }); },
      };
      server.emit('request', req, res);
    });
  }

  async function send(method, route, options = {}) {
    const { body, headers: extra, omitCsrf, address, encrypted, raw } = options;
    const headers = { host: port ? `127.0.0.1:${port}` : '127.0.0.1', 'content-type': 'application/json', ...(cookie && { cookie }),
      ...(csrf && !omitCsrf && { 'x-console-csrf': csrf }), ...extra };
    const chunks = options.chunks ?? (body === undefined ? [] : [JSON.stringify(body)]);
    const url = raw ? route : '/api/v1' + route;
    const response = await request(method, url, { headers, chunks, address, encrypted });
    const setCookie = response.headers['set-cookie'];
    if (setCookie) {
      const value = Array.isArray(setCookie) ? setCookie[0] : setCookie;
      cookie = value.split(';')[0];
      csrf = undefined;
    }
    const isJson = response.headers['content-type']?.startsWith('application/json');
    response.body = isJson ? JSON.parse(response.text) : undefined;
    if (route === '/session' && response.status === 200) csrf = response.body.csrfToken;
    output.push(response);
    return response;
  }

  return { send, output, getCookie: () => cookie };
}

module.exports = { createConsoleClient };

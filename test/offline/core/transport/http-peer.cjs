// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const http = require('node:http');
const net = require('node:net');
const { gzipSync } = require('node:zlib');

// 相同的 HTTP 对端可以从 TCP 监听或父子进程的本地 socketpair 收包。
function createPeer() {
  const numbers = new WeakMap();
  let count = 0;
  const server = http.createServer(async (req, res) => {
    if (!numbers.has(req.socket)) numbers.set(req.socket, ++count);
    const socket = `${process.pid}-${numbers.get(req.socket)}`;
    const url = new URL(req.url, 'http://fixture.invalid');
    if (url.pathname === '/sse') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: 甲\n\n');
      if (url.searchParams.has('hold')) return;
      return setTimeout(() => res.end('data: 乙\n\n'), 30);
    }
    if (url.pathname === '/stall') { res.write('开头'); return; }
    if (url.pathname === '/redirect') { res.writeHead(307, { location: '/echo' }); return res.end(); }
    if (url.pathname === '/reset') return req.socket.destroy();
    if (url.pathname === '/gzip') {
      res.setHeader('content-encoding', 'gzip');
      return res.end(gzipSync('压缩响应'));
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const result = JSON.stringify({
      ok: true, socket, method: req.method, headers: req.headers, rawHeaders: req.rawHeaders, body: Buffer.concat(chunks).toString('base64'),
    });
    const delay = Number(url.searchParams.get('delay'));
    if (!delay) return res.end(result);
    const timer = setTimeout(() => res.end(result), delay);
    res.once('close', () => clearTimeout(timer));
  });
  server.keepAliveTimeout = 60000;
  return server;
}

if (require.main === module) {
  const socket = new net.Socket({ fd: 3, readable: true, writable: true });
  createPeer().emit('connection', socket);
}

module.exports = { createPeer };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { gzipSync } = require('node:zlib');

function installPeer(t, { verifyLookup = false } = {}) {
  const children = [];
  t.after(() => Promise.all(children.filter(child => child.exitCode === null && child.signalCode === null).map(child => {
    const finished = new Promise(resolve => child.once('exit', resolve));
    child.kill();
    return finished;
  })));
  const locations = [];
  function open(host) {
    locations.push(host);
    const child = spawn(process.execPath, [__filename], { stdio: ['ignore', 'ignore', 'inherit', 'pipe'] });
    children.push(child);
    return child.stdio[3];
  }
  t.mock.method(http.Agent.prototype, 'createConnection', (options, callback) => {
    if (!verifyLookup || net.isIP(options.host)) return open(options.host);
    options.lookup(options.host, { all: true }, (error, addresses) => {
      if (error) callback(error);
      else callback(null, open(addresses[0].address));
    });
  });
  t.mock.method(net, 'connect', options => {
    const socket = open(options.host || options.hostname);
    process.nextTick(() => socket.emit('connect'));
    return socket;
  });
  return locations;
}

if (require.main === module) {
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    response.setHeader('connection', 'close');
    const url = new URL(request.url, 'http://fixture.invalid');
    if (url.pathname === '/across') {
      return response.writeHead(307, { location: 'http://next.fixture.invalid/echo?fixture=query' }).end();
    }
    if (url.pathname === '/within/path') return response.writeHead(307, { location: '../echo' }).end();
    if (url.pathname === '/verify-same/v1/models') return response.writeHead(307, { location: '/echo/v1/models' }).end();
    if (url.pathname === '/verify-cross/v1/models') {
      return response.writeHead(307, { location: 'http://next.fixture.invalid/echo/v1/models' }).end();
    }
    if (url.pathname === '/compressed') {
      response.setHeader('content-encoding', 'gzip');
      return response.end(gzipSync(JSON.stringify({ padding: '甲'.repeat(2000) })));
    }
    const wire = [request.method, request.url, request.rawHeaders, Buffer.concat(chunks).toString('base64')];
    if (url.pathname.endsWith('/models')) {
      return response.end(JSON.stringify({ data: [{ id: 'fixture-model' }], wire }));
    }
    const answer = { choices: [{ message: { content: '合成回包。' }, finish_reason: 'stop' }], wire };
    response.setHeader('content-type', 'application/json');
    return response.end(JSON.stringify(answer));
  });
  server.emit('connection', new net.Socket({ fd: 3, readable: true, writable: true }));
}

module.exports = { installPeer };

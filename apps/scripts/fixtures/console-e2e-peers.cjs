// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const http = require('node:http');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { botApi } = require('./telegram-bot-api.cjs');
const { fixtureResponse, fixtureCredential } = require('./openai-model-api.cjs');

function modelPeer(reply) {
  const requests = [];
  function response({ method, url, authorization, body }) {
    if (authorization !== 'Bearer ' + fixtureCredential) return [401, '{}'];
    if (method === 'GET' && url === '/models/v1/models') return fixtureResponse(url);
    if (method === 'POST' && url === '/models/v1/chat/completions') {
      const request = JSON.parse(body);
      requests.push(request);
      return fixtureResponse(url, { reply: typeof reply === 'function' ? reply(request) : reply });
    }
    return [404, '{}'];
  }
  return { response, requests };
}

function telegramPeer(token) {
  let next = 1;
  const updates = [];
  const messages = [];
  let polling = false;
  const respond = botApi({
    async poll({ offset, timeout }, signal) {
      if (timeout) {
        polling = true;
        await delay(75, undefined, { signal });
      }
      return updates.filter(update => update.update_id >= offset);
    },
    send(args) {
      messages.push(args);
      return { message_id: messages.length + 100 };
    },
  });
  async function response({ method, url, body, signal }) {
    const match = /^\/bot([^/]+)\/([a-zA-Z]+)$/u.exec(url);
    if (!match || match[1] !== token || !['POST', 'GET'].includes(method)) return [404, '{}'];
    const result = await respond(match[2], body ? JSON.parse(body) : {}, signal);
    return [200, JSON.stringify({ ok: true, result })];
  }
  function deliver(owner, text) {
    const id = next++;
    updates.push({ update_id: id, message: { message_id: id, date: Math.floor(Date.now() / 1000),
      from: { id: owner, is_bot: false, first_name: 'Fixture' }, chat: { id: owner, type: 'private' }, text } });
  }
  return { response, deliver, messages, polling: () => polling };
}

async function listenPeer(peer) {
  const server = http.createServer(async (request, response) => {
    const controller = new AbortController();
    response.once('close', () => controller.abort());
    try {
      let body = '';
      for await (const chunk of request) body += chunk;
      const [status, bytes] = await peer.response({ method: request.method, url: request.url,
        authorization: request.headers.authorization, body, signal: controller.signal });
      response.writeHead(status, { 'Content-Type': 'application/json' }).end(bytes);
    } catch {
      if (!response.destroyed) response.writeHead(500).end('{}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { base: 'http://127.0.0.1:' + server.address().port,
    close() {
      return new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      });
    } };
}

module.exports = { modelPeer, telegramPeer, listenPeer };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { isIP, SocketAddress } = require('node:net');
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

function addressKey(value) {
  if (typeof value !== 'string') return undefined;
  const version = isIP(value);
  if (version === 4) return value;
  if (version !== 6 || value.includes('%')) return undefined;
  const address = new SocketAddress({ address: value, family: 'ipv6' }).address;
  if (!address.startsWith('::ffff:')) return address;
  const mapped = address.slice(7);
  if (isIP(mapped) === 4) return mapped;
  return mapped.split(':').flatMap(part => {
    const word = parseInt(part || '0', 16);
    return [word >> 8, word & 255];
  }).join('.');
}

function readOrigin(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^https?:\/\//iu.test(value)) throw new Error('控制台 publicOrigin 无效');
  const url = new URL(value);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('控制台 publicOrigin 需要 HTTP(S) 来源地址');
  }
  return url.origin;
}

function createRequestOrigin({ trustedProxies = [], publicOrigin } = {}) {
  const origin = readOrigin(publicOrigin);
  const publicAddress = origin && new URL(origin);
  if (!Array.isArray(trustedProxies) || [...trustedProxies].some(value => !addressKey(value))) {
    throw new Error('控制台 trustedProxies 需要 IP 地址列表');
  }
  const trusted = new Set(trustedProxies.map(addressKey));

  function connection(request) {
    const peer = addressKey(request.socket.remoteAddress) ?? request.socket.remoteAddress;
    const viaProxy = trusted.has(peer);
    let address = peer;
    const forwarded = request.headers['x-forwarded-for'];
    if (viaProxy && typeof forwarded === 'string') {
      const chain = forwarded.split(',').map(value => addressKey(value.trim()));
      if (chain.every(Boolean)) {
        // 只跨过受信任的代理，客户端自行附加的更左侧地址没有权威性。
        address = chain.findLast(value => !trusted.has(value)) ?? peer;
      }
    }
    const secure = origin ? origin.startsWith('https:')
      : Boolean(request.socket.encrypted || (viaProxy && request.headers['x-forwarded-proto'] === 'https'));
    return { address, secure };
  }

  function acceptedHost(request) {
    const host = request.headers.host;
    if (request.headersDistinct?.host?.length > 1 || typeof host !== 'string') return undefined;
    const hostname = /^([a-z0-9.-]+|\[[0-9a-f:]+\])(?::[0-9]{1,5})?$/iu.exec(host)?.[1].toLowerCase();
    if (!hostname) return undefined;
    const address = URL.parse(`${publicAddress?.protocol ?? 'http:'}//${host}`);
    if (address && (loopbackHosts.has(hostname) || address.host === publicAddress?.host)) return host;
  }

  function acceptsOrigin(value, host, secure) {
    if (origin !== undefined) return value === origin;
    return value === undefined || value === new URL(`${secure ? 'https' : 'http'}://${host}`).origin;
  }

  return { connection, acceptedHost, acceptsOrigin };
}

module.exports = { createRequestOrigin };

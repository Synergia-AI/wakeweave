// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const dns = require('node:dns');
const { isIP } = require('node:net');
// 网段表和工具出网（web_fetch、run_command 的 curl）共用一份，见 public-address.js。
const { isPublicAddress: publicAddress } = require('./public-address.js');

function hostname(url) {
  return url.hostname.replace(/^\[|\]$/gu, '').replace(/\.$/u, '');
}

function modelUrl(input) {
  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new TypeError('模型请求需要无用户信息的 HTTP(S) 地址');
  }
  return url;
}

function blockedAddress() {
  return Object.assign(new Error('模型出站策略拒绝敏感或无效的目标地址'), { code: 'MODEL_ADDRESS_BLOCKED' });
}

function isPublicAddress(address, family) {
  return isIP(address) === family && publicAddress(address);
}

function createModelAddressPolicy(allowedHosts, resolve = dns.lookup) {
  const allowed = new Set(allowedHosts.map(value => {
    if (typeof value !== 'string' || /[\s/?#@*]/u.test(value) || (!isIP(value) && value.includes(':') && !/^\[.*\]$/u.test(value))) {
      throw new TypeError('模型出站放行项需要精确主机名或 IP 地址');
    }
    return hostname(modelUrl(`http://${isIP(value) === 6 ? `[${value}]` : value}`));
  }));

  return {
    checkLiteral(url) {
      const host = hostname(url);
      const family = isIP(host);
      if (family && !allowed.has(host) && !isPublicAddress(host, family)) throw blockedAddress();
    },
    lookup(host, options, callback) {
      // 交给 socket 的正是本次校验返回的地址。双栈拨号也只拿这一组结果。
      resolve(host, options, (error, address, family) => {
        if (error) return callback(error);
        const records = options.all ? address : [{ address, family }];
        const approved = allowed.has(host.toLowerCase().replace(/\.$/u, ''));
        if (!records.length || records.some(record => ![4, 6].includes(record.family) || isIP(record.address) !== record.family
            || (!approved && !isPublicAddress(record.address, record.family)))) return callback(blockedAddress());
        return callback(null, address, family);
      });
    },
  };
}

module.exports = { createModelAddressPolicy, hostname, modelUrl };

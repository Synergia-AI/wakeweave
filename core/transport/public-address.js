// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// 工具出网（web_fetch 每一跳、run_command 里的 curl）共用的公网判定。
// 只放行确实属于公网的地址：私网、本机、链路本地、运营商共享地址、文档与基准测试段、6to4、Teredo、
// 云平台固定的元数据地址、组播与保留段都不算；IPv6 只认 2000::/3 全球单播，IPv4 映射地址按它的 IPv4 判。
// 网段和模型出站策略同一口径，两边不再各维护一份长短不一的私网表。

const dns = require('node:dns');
const { BlockList, isIP } = require('node:net');

const restricted = new BlockList();
// Azure WireServer 使用固定的 IPv4 平台虚拟地址。
const azureWireServer = [168, 63, 129, 16].join('.');
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3], [azureWireServer, 32],
]) restricted.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
]) restricted.addSubnet(network, prefix, 'ipv6');

const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const mappedV6 = new BlockList();
mappedV6.addSubnet('::ffff:0:0', 96, 'ipv6');

const LOCAL_NAME = /(?:^|\.)(?:localhost|local|internal|lan|home|localdomain)$/u;

function bareHost(host) {
  return String(host || '').replace(/^\[|\]$/gu, '').replace(/\.$/u, '').toLowerCase();
}

/** 是不是公网地址；不是合法 IP 的一律当不是 */
function isPublicAddress(address) {
  const value = bareHost(address);
  const family = isIP(value);
  if (family === 4) return !restricted.check(value, 'ipv4');
  if (family === 6) {
    return !restricted.check(value, 'ipv6') && (mappedV6.check(value, 'ipv6') || globalV6.check(value, 'ipv6'));
  }
  return false;
}

/** 主机名本身就指向本机或内网（localhost、.local、.internal 这类） */
function isLocalHostname(host) {
  const value = bareHost(host);
  return !value || LOCAL_NAME.test(value);
}

function notPublic(host) {
  return Object.assign(new Error('不打开本机或内网地址'), { code: 'NOT_PUBLIC_ADDRESS', host });
}

/**
 * 解析一个主机，所有地址都是公网才返回 [{ address, family }]；有一个不是就整体拒绝。
 * 调用方拿这组地址去连（固定解析），不再让连接时另查一次 DNS。
 */
async function resolvePublicHost(host, lookup = dns.promises.lookup) {
  const value = bareHost(host);
  if (isLocalHostname(value)) throw notPublic(value);
  const records = isIP(value) ? [{ address: value, family: isIP(value) }] : await lookup(value, { all: true });
  if (!records.length || records.some((entry) => !isPublicAddress(entry.address))) throw notPublic(value);
  return records.map(({ address }) => ({ address, family: isIP(address) }));
}

module.exports = { isPublicAddress, isLocalHostname, resolvePublicHost, bareHost };

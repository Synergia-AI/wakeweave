// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const net = require('node:net');
const path = require('node:path');

const allowedPorts = new Set((process.env.FIXTURE_LOOPBACK_PORTS || '').split(','));
const root = path.resolve(process.env.AGENT_DEPLOY_ROOT);
const loopback = new Set(['127.0.0.1', '::1', 'localhost']);

function allowed(first, second) {
  const options = first && typeof first === 'object' ? first
    : typeof first === 'string' && Number.isNaN(Number(first)) ? { path: first } : { port: first, host: second };
  if (typeof options.path === 'string') return path.resolve(options.path).startsWith(root + path.sep);
  return loopback.has(options.host || 'localhost') && allowedPorts.has(String(options.port));
}

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (allowed(first, typeof args[1] === 'string' ? args[1] : undefined)) return connect.apply(this, args);
  const error = new Error('离线夹具只允许连接该次测试启动的端点');
  error.code = 'EHOSTUNREACH';
  // 异步发出错误，与系统连接失败的事件形状一致。
  process.nextTick(() => this.destroy(error));
  return this;
};

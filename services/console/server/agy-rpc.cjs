// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const net = require('node:net');
const { randomUUID } = require('node:crypto');
const { encodeFrame, createBoundedFrameReader } = require('../../../core/contracts/engine-jsonl.cjs');

const timeouts = { refresh_agy_usage: 60_000, set_agy_account: 300_000 };
const maxFrameBytes = 1024 * 1024;

function createAgyRpc({ socketPath, connect = net.createConnection, timeoutMs }) {
  return (op, payload) => new Promise(resolve => {
    const requestId = randomUUID();
    const source = 'terminal';
    const context = { source, trustZone: 'terminal' };
    const socket = connect(socketPath);
    const timer = setTimeout(() => finish(null), timeoutMs ?? timeouts[op] ?? 5_000);

    function finish(frame) {
      clearTimeout(timer);
      socket.destroy();
      resolve(frame);
    }

    socket.once('connect', () => {
      socket.write(encodeFrame({ type: 'request', requestId, op, source, context, payload }));
    });
    socket.once('error', () => finish(null));
    socket.once('close', () => finish(null));
    socket.on('data', createBoundedFrameReader(maxFrameBytes, frame => {
      // 引擎共用这条流推送事件。只处理本请求的有效响应。
      if (frame?.type !== 'response' || frame.requestId !== requestId || typeof frame.ok !== 'boolean') return false;
      finish(frame);
      return true;
    }));
  });
}

module.exports = { createAgyRpc };

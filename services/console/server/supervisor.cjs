// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const net = require('node:net');
const path = require('node:path');

function request(socketPath, action) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let text = '';
    const timeout = setTimeout(() => socket.destroy(Error('监督进程响应逾时')), action === 'restart' ? 215_000 : 5_000);
    socket.setEncoding('utf8');
    socket.on('error', reject);
    socket.once('connect', () => socket.write(action + '\n'));
    socket.on('data', chunk => {
      text += chunk;
      if (text.length > 4096) socket.destroy(Error('监督进程响应过长'));
    });
    socket.once('end', () => {
      try {
        resolve(JSON.parse(text));
      } catch (error) {
        reject(error);
      }
    });
    socket.once('close', () => {
      clearTimeout(timeout);
      reject(Error('监督套接字已关闭'));
    });
  });
}

function createSupervisorControl(socketPath, send = request) {
  if (typeof socketPath !== 'string' || !path.isAbsolute(socketPath) || socketPath.includes('\0')) {
    throw Error('监督套接字需要绝对路径');
  }
  return {
    async status() {
      try {
        return (await send(socketPath, 'status')) ?? {};
      } catch {
        return {};
      }
    },
    async restart() {
      const result = await send(socketPath, 'restart');
      if (result?.restarted !== true) throw Error('监督进程重启执行失败');
      return { restarted: true };
    },
  };
}

module.exports = { createSupervisorControl };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { once } = require('node:events');
const { acquireInstanceLock, processAliveAtLock } = require('../../core/durable/instance-lock.js');

function controlDirectory(socketPath) {
  const directory = path.dirname(socketPath);
  fs.mkdirSync(directory, { mode: 0o700, recursive: true });
  const info = fs.lstatSync(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) {
    throw Error('监督套接字需要由当前用户独占的 0700 目录');
  }
}

function handleControl(socket, { status, restart }) {
  let input = '';
  socket.setEncoding('utf8');
  socket.setTimeout(5_000, () => socket.destroy());
  socket.on('error', () => socket.destroy());
  socket.on('data', async function receive(chunk) {
    input += chunk;
    if (input.length > 32) return socket.destroy();
    if (!input.includes('\n')) return;
    socket.off('data', receive);
    socket.setTimeout(0);
    try {
      const handlers = { 'status\n': status, 'restart\n': restart };
      if (!Object.hasOwn(handlers, input)) throw Error('无效的监督操作');
      socket.end(JSON.stringify(await handlers[input]()) + '\n');
    } catch {
      socket.end('{"error":"operation_failed"}\n');
    }
  });
}

async function reclaimControlSocket(file) {
  const previous = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
  if (!previous) return;
  if (!previous.isSocket() || previous.uid !== BigInt(process.getuid())) throw Error('监督套接字地址已被占用');
  const probe = net.createConnection({ path: file, signal: AbortSignal.timeout(5000) });
  try {
    await once(probe, 'connect');
    throw Error('已有监督实例监听，保留控制套接字');
  } catch (error) {
    if (!['ECONNREFUSED', 'ENOENT'].includes(error.code)) throw error;
    const current = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
    if (!current) return;
    if (error.code !== 'ECONNREFUSED' || !current.isSocket() || previous.ino !== current.ino
        || previous.dev !== current.dev || previous.ctimeNs !== current.ctimeNs) throw Error('监督套接字已变动');
    fs.unlinkSync(file);
  } finally { probe.destroy(); }
}

async function listenControl(socketPath, operations) {
  controlDirectory(socketPath);
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    handleControl(socket, operations);
  });
  // 两个接班者不能同时清理旧地址；一直持锁到 bind 及权限设置结束。
  const lock = acquireInstanceLock(socketPath + '.startup.lock', { isAlive: processAliveAtLock });
  try {
    await reclaimControlSocket(socketPath);
    server.listen(socketPath);
    await once(server, 'listening');
    try { fs.chmodSync(socketPath, 0o600); }
    catch (error) { server.close(); throw error; }
  } finally { lock.release(); }
  return () => {
    for (const socket of sockets) socket.destroy();
    return new Promise(resolve => server.close(resolve));
  };
}

module.exports = { listenControl, handleControl, controlDirectory };

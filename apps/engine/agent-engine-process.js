// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');

const { acquireInstanceLock, processAliveAtLock } = require('../../core/durable/instance-lock.js');
const fs = require('node:fs');
const path = require('node:path');

function startEngineProcess({ createDaemon, workdir, shutdownDeadlineMs = 100_000 }) {
  // 只在真正当 daemon 跑时安装；被 smoke 测试 require 时不改动 console。
  require('../shared/log-stamp.js').installLogTimestamps();
  process.umask(0o077);
  for (const privatePath of [
    path.join(workdir, '.env'),
    path.join(workdir, '.env.openrouter'),
    path.join(workdir, runtimeName('engineLogFile')),
    path.join(workdir, runtimeName('engineErrorLogFile')),
    path.join(workdir, runtimeName('terminalEventsFile')),
    path.join(workdir, runtimeName('conversationHistoryFile')),
    path.join(workdir, runtimeName('transcriptFile')),
    path.join(workdir, '.openrouter-usage.jsonl'),
  ]) {
    try { fs.chmodSync(privatePath, 0o600); } catch (error) {
      if (error.code !== 'ENOENT') console.error(`[permissions] chmod 600 失败 ${privatePath}: ${diagnosticError(error)}`);
    }
  }
  // 跟 bridge.js 完全同款的 .env / .env.openrouter / config.json 读取方式，
  // 两边读的是同一份配置，不能各写一套容易读岔
  const env = {};
  try {
    for (const line of fs.readFileSync(path.join(workdir, '.env'), 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
      if (m) env[m[1]] = m[2];
    }
  } catch (_) { /* ignore */ }
  try {
    for (const line of fs.readFileSync(path.join(workdir, '.env.openrouter'), 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
      if (m) env[m[1]] = m[2];
    }
  } catch (_) { /* 没有这个文件也不报错——只有 backendMode=openrouter 时才真的需要 */ }
  const config = require('../../core/config/deployment-json.cjs').readDeploymentJson(path.join(workdir, 'config.json'));

  const lock = acquireInstanceLock(path.join(workdir, runtimeName('engineLockFile')), { isAlive: processAliveAtLock });
  const releaseLock = () => lock.release();
  process.once('exit', releaseLock);
  const daemon = createDaemon({
    engineOpts: { config, env, workdir },
    log: console.log,
  });
  daemon.ready.then(() => {
    console.log(`${runtimeName('agentDisplay')} engine daemon 已启动｜PID ${process.pid}｜socket ${runtimeName('engineSocketFile')}｜模型 ${config.model || '默认'}｜backendMode ${config.backendMode || 'agy'}｜semanticMemoryMode=${config.semanticMemoryMode || 'off'}`);
  }).catch((error) => {
    const socket = path.join(workdir, runtimeName('engineSocketFile'));
    console.error(`引擎守护进程启动失败（${diagnosticError(error)}），套接字 ${socket}（${Buffer.byteLength(socket)} 字节）。`
      + '请检查是否已有引擎监听。路径过长时先停服务，保留完整数据并迁至较短的持久目录，'
      + '同步修改各进程的 AGENT_DEPLOY_ROOT，检查目录写入和套接字监听权限。');
    daemon.close();
    releaseLock();
    process.exit(1);
  });

  // 排空出错原来只打一行「未完成，保留进程」，挂到 systemd 强杀。
  // 现在出错或到点（停机超时 120 秒，留 20 秒余量）就放锁退出；心跳账本每笔都已落盘，没跑完的回合下次按缺拍补记。
  const exitAfterFailedDrain = (why) => {
    daemon.reportUnsavedNotifications?.();
    console.error(`[maintenance] ${why}，先退出`);
    releaseLock();
    process.exit(1);
  };
  let shutdown;
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      if (shutdown) return;
      shutdown = new AbortController();
      setTimeout(() => {
        shutdown.abort();
        exitAfterFailedDrain(`排空 ${shutdownDeadlineMs / 1000} 秒还没完成`);
      }, shutdownDeadlineMs).unref?.();
      daemon.drainClose(shutdown.signal).then(() => { releaseLock(); process.exit(0); })
        .catch(error => exitAfterFailedDrain(`排空没完成：${diagnosticError(error)}`));
    });
  }
}

module.exports = { startEngineProcess };

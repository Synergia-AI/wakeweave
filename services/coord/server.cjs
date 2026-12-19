// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// 跨机协调服务为多座 Telegram 桥提供共同的状态和锁。
//
// 群配置、回执去重、群限速、迁群日志及停机控制原先依赖本地文件和本地锁。
// 多台机器各自持锁会造成配置分歧、重复回执和双份额度。文件异步同步无法提供原子性，所以由单个服务统一协调。
//
// 形态：一个进程、一个 SQLite（WAL + synchronous=FULL）、一个 loopback HTTP 端口。
//   · 每个写操作 = 一个 BEGIN IMMEDIATE 事务；单进程 + 同步 DatabaseSync ⇒ 全部写操作天然串行化，无并发窗口。
//   · 响应返回之前事务已提交且已 fsync（synchronous=FULL）——客户端拿到 200 就是持久化了。
//   · 时间一律用**服务端时钟**：客户端只传时长（leaseMs / intervalMs），不传绝对时间。
//   · 租约（lease）+ 围栏 token（fencing）：claim 返回唯一 token；后续 renew/complete/fail/sent/release
//     都必须带同一个 token；租约过期后被别人拿走，旧 token 的一切写入被拒（409 FENCED）并留审计，
//     绝不会「两个人同时以为自己持锁」。
//   · /flow 的语义直接复用 shared/group-flow.cjs 的 applyFlowCommandToState（TTL / 序号防乱序 / clamp）——
//     不重写一份，避免两套算法漂移。
//
// 同机客户端直接连回环，其他机器经已有 SSH 隧道访问同一个入口。服务不暴露公网端口。
// 读取权限为 0600 的认证文件。两个调用方标头用于审计，凭据本身不按标头分级授权。
// 注：下面的 db.exec 是 node:sqlite 的 SQL 执行，与 child_process 无关。

const deployment = require('./load-deployment.cjs');
const fs = require('node:fs');
const { createCoordServer, loadTokens } = require('./http-server.cjs');
const { createCoordService, DEFAULT_LEASE_MS } = require('./coord-service.cjs'); // 此入口支持 request_key 重试，列迁移由 database.cjs 执行。

const DEFAULT_PORT = deployment.port;

function main() {
  const dbFile = process.env.COORD_DB || deployment.dbFile;
  const tokenFile = process.env.COORD_TOKEN_FILE || deployment.tokenFile;
  const tokensFile = process.env.COORD_TOKENS_FILE || '';
  const port = Number(process.env.COORD_PORT || DEFAULT_PORT);
  const host = process.env.COORD_HOST || deployment.host;
  const auth = loadTokens({ tokenFile, tokensFile });
  const log = (line) => console.error(`[${new Date().toISOString()}] ${line}`);
  const service = createCoordService({ dbFile, serviceName: deployment.serviceName, log });
  const server = createCoordServer({ service, ...auth, log });
  server.listen(port, host, () => log(`[coord] listening on ${host}:${port} db=${dbFile}`));
  const stop = () => { log('[coord] stopping'); server.closeAllConnections?.(); server.close(() => { service.close(); process.exit(0); }); setTimeout(() => process.exit(0), 3000).unref(); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}

module.exports = { createCoordService, createCoordServer, DEFAULT_PORT, DEFAULT_LEASE_MS };
if (require.main === module) main();

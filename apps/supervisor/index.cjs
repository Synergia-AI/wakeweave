// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { codeRoot, deployRoot } = require('../../core/config/deploy-root.js');
const { environmentValue } = require('../../core/config/deployment-environment.cjs');
const { parseDeploymentJson } = require('../../core/config/deployment-json.cjs');
const { createConfigJsonStore } = require('../../core/config/config-json-store.js');
const { backgroundProviderStations, providerStations } = require('../../providers/routing/provider-stations.js');
const { readJson, writeJson, writeText } = require('../../services/console/server/files.cjs');
const { supervise, superviseRuntime } = require('./processes.cjs');
const { listenControl } = require('./control-server.cjs');

const commonEnvironment = [
  'PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'NODE_USE_ENV_PROXY', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'AGENT_DEPLOY_ROOT', 'AGENT_SHARED_ROOT', 'AGENT_DEPLOY_PROFILE', 'AGENT_DEPLOY_SELECTION_FILE',
  'AGENT_PERSONA_PACK', 'CONSOLE_TELEGRAM_API_BASE',
];
const roleEnvironment = {
  console: ['DOMAIN', 'CONSOLE_PORT', 'CONSOLE_TRUSTED_PROXY', 'CONSOLE_SUPERVISOR_SOCKET', 'PROJECT_BOT_LIMITS_FILE'],
  engine: ['HELPER_QUOTA_FILE', 'AGENT_DUMP_400_DIR', 'OWNER_CARE_DIR', 'OWNER_CARE_STATE_DIR'],
  bridge: ['PROJECT_BOT_LIMITS_FILE', 'PROJECT_COORD_HOST'],
  'memory-worker': ['HELPER_QUOTA_FILE', 'AGENT_DUMP_400_DIR'],
  'event-worker': ['AGENT_DUMP_400_DIR'],
  'status-worker': ['HELPER_QUOTA_FILE', 'STATUS_CARD_HUB_URL', 'STATUS_CARD_HUB_SECRET_FILE'],
};

function seed(root, socketPath, env = process.env) {
  if (!fs.existsSync(path.join(root, '.env'))) writeText(path.join(root, '.env'), `WORKDIR=${root}\n`);
  const config = path.join(root, 'config.json');
  const enableEnrollment = env.AGENT_AGY_ENROLLMENT === '1';
  const emptyPool = () => ({ enabled: true, scope: [], accounts: { enabled: true, pool: [] } });
  if (!fs.existsSync(config)) writeJson(config, {
    engineMode: 'daemon', backendMode: 'openrouter', privateUserIds: [], allowedGroups: {}, heartbeatEnabled: false,
    ...(enableEnrollment && { agyMain: emptyPool() }),
  });
  else if (enableEnrollment) createConfigJsonStore(config, { parse: parseDeploymentJson }).update(current => {
    if (Object.hasOwn(current, 'agyMain')) return { unchanged: true };
    current.agyMain = emptyPool();
  });
  if (env.AGENT_DEPLOY_SELECTION_FILE && !fs.existsSync(env.AGENT_DEPLOY_SELECTION_FILE)) {
    writeJson(env.AGENT_DEPLOY_SELECTION_FILE, { personaPack: 'example' });
  }
  const stale = fs.lstatSync(socketPath, { throwIfNoEntry: false });
  if (stale && !stale.isSocket()) throw Error('监督套接字地址已被占用');
  return Boolean(readJson(path.join(root, 'console', 'wizard.json')).finish);
}

function runtimeEntry(name) {
  return path.join(codeRoot(), `agent-${name}.js`);
}

function launchRuntimeChild(root, name, file, spawnProcess = spawn, env = process.env) {
  // 控制台列出内置站，事件 worker 读取后台环境站。其他入口从部署文件读取凭据。
  const stations = name === 'console' ? providerStations : name === 'event-worker' ? backgroundProviderStations : [];
  const stationFields = stations.flatMap(({ keyEnv, urlEnv }) => urlEnv ? [keyEnv, urlEnv] : [keyEnv]);
  const childEnv = {};
  for (const key of [...commonEnvironment, ...roleEnvironment[name], ...stationFields]) {
    const value = environmentValue(key, env);
    if (value !== undefined) childEnv[key] = value;
  }
  const stdio = ['ignore', 'pipe', 'pipe'];
  if (name === 'bridge') stdio.push('ipc');
  return spawnProcess(process.execPath, [file], { cwd: root, env: childEnv, stdio });
}

async function main() {
  process.umask(0o077);
  const root = deployRoot();
  const socketPath = process.env.CONSOLE_SUPERVISOR_SOCKET;
  if (!socketPath || !path.isAbsolute(socketPath)) throw Error('需要设置监督套接字绝对路径');
  const configured = seed(root, socketPath);
  const child = (name, file) => supervise({ name, launch: () =>
    launchRuntimeChild(root, name, file) });
  const controller = superviseRuntime({
    engine: child('engine', runtimeEntry('engine')),
    bridge: child('bridge', path.join(codeRoot(), 'bridge.js')),
    workers: ['memory-worker', 'event-worker', 'status-worker'].map(name => child(name, runtimeEntry(name))),
    console: child('console', path.join(codeRoot(), 'apps/console/index.cjs')),
  });
  const closeControl = await listenControl(socketPath, controller);
  let shuttingDown = false;
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      Promise.all([closeControl(), controller.stop(signal)]).catch(() => { process.exitCode = 1; });
    });
  }
  controller.start({ configured });
}

if (require.main === module) {
  main().catch(error => {
    console.error(`[supervisor] 启动失败（${diagnosticError(error)}）。`);
    process.exitCode = 1;
  });
}

module.exports = { launchRuntimeChild, seed };

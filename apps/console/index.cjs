// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { codeRoot, deployRoot } = require('../../core/config/deploy-root.js');
const { SelectionError, selectionFile } = require('../shared/deployment-selection.js');
const { environmentValue } = require('../../core/config/deployment-environment.cjs');
const { createBotLimitsSettings } = require('../../core/config/bot-limits-settings.js');
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');
const { acquireInstanceLock } = require('../../core/durable/instance-lock.js');
const { createConsoleServer, consoleAddress } = require('../../services/console/server/index.cjs');
const { privateDirectory } = require('../../services/console/server/files.cjs');
const { createEngineControl } = require('../../services/console/server/engine.cjs');
const { createPersonas } = require('../../services/console/server/persona.cjs');
const { createTelegramPort } = require('../../services/console/server/telegram.cjs');
const { createModelOutbound } = require('../../core/transport/model-outbound.js');

function requireRoutingFiles(project) {
  const missing = ['providers/routing/station-library/index.js', 'core/config/chain-settings.js']
    .filter(file => !fs.existsSync(path.join(project, file)));
  if (missing.length) {
    throw Object.assign(new Error('缺少控制台模块'), { missingRouting: missing });
  }
}

function routing(root, settings) {
  const { createStationLibrary } = require('../../providers/routing/station-library/index.js');
  const { createDefaultVerifier } = require('../../providers/routing/station-library/default-verifier.js');
  const { readEnvironment } = require('../../providers/routing/station-library/builtin.js');
  const { createChainSettings } = require('../../core/config/chain-settings.js');
  const outbound = createModelOutbound(settings, { env: settings?.allowEnvironmentHosts?.length ? readEnvironment(root) : process.env });
  const stations = createStationLibrary({ root, verifier: createDefaultVerifier({ outbound }) });
  return { stations, chains: createChainSettings({ root, library: stations }) };
}

function readNames(directory, entry = path.join(directory, 'index.js')) {
  const namesFile = path.join(directory, 'names.js');
  delete require.cache[namesFile];
  return require(entry).personaPack.section('names');
}

function start() {
  const project = codeRoot();
  const root = deployRoot();
  requireRoutingFiles(project);
  const deployProfile = require('../shared/install-agent-deploy-profile.js');
  const ports = routing(root, deployProfile.modelOutbound);
  const config = deployProfile.console ?? {};
  const botLimits = config.botLimits === true ? createBotLimitsSettings({
    file: path.resolve(environmentValue('PROJECT_BOT_LIMITS_FILE') || deployProfile.paths.telegramBotLimitsFile),
    person: runtimeName('agentKey'), owner: runtimeName('ownerKey'),
  }) : undefined;
  const address = consoleAddress(config);
  if (address.remote && config.publicOrigin === undefined && !config.localOnly) {
    console.warn('控制台档案允许远程监听，但尚未设置 deployProfile.console.publicOrigin。请填写浏览器使用的完整 HTTP(S) 来源（含非默认端口），然后重启控制台。');
    console.warn('The console profile allows remote listening and has no deployProfile.console.publicOrigin. Set it to the full HTTP(S) origin used by your browser (include any non-default port), then restart the console.');
  }
  const tls = config.tls ? {
    cert: fs.readFileSync(config.tls.certFile), key: fs.readFileSync(config.tls.keyFile),
  } : undefined;
  const exampleNames = readNames(path.join(project, 'persona/example'));
  const personas = createPersonas({ root, codeRoot: project, exampleNames, readNames,
    selectionFile: selectionFile(),
    personaOverride: environmentValue('AGENT_PERSONA_PACK') });
  const engine = createEngineControl(config.engine);
  const lock = acquireInstanceLock(path.join(privateDirectory(path.join(root, 'console')), 'instance.lock'));
  let server;
  try {
    server = createConsoleServer({ ...ports, root, webRoot: path.join(project, 'services/console/web'),
      personas, telegram: createTelegramPort({ baseUrl: config.telegramApiBase }), engine, botLimits, tls,
      trustedProxies: config.trustedProxies, publicOrigin: config.publicOrigin });
  } catch (error) {
    lock.release();
    throw error;
  }

  server.once('close', () => lock.release());
  server.once('error', error => {
    const host = address.host.includes(':') ? `[${address.host}]` : address.host;
    const endpoint = `${host}:${address.port}`;
    if (error.code === 'EADDRINUSE') {
      console.error(`控制台无法监听（地址已被占用）。请释放 ${endpoint} 或修改 deployProfile.console.port 后重试。`);
      console.error(`The console cannot listen because the address is already in use. Free ${endpoint} or change deployProfile.console.port and retry.`);
    } else {
      const reason = require('../../core/contracts/diagnostic-error.cjs').diagnosticError(error);
      console.error(`控制台无法监听（${reason}）${endpoint}，请检查地址、端口和运行环境的监听权限。`);
      console.error(`The console cannot listen on ${endpoint}. Check the address, port and permission to listen.`);
    }
    lock.release();
    process.exitCode = 1;
  });
  server.listen(address.port, address.host, () => {
    const { address: host, port } = server.address();
    console.log(`控制台监听 ${tls ? 'HTTPS' : 'HTTP'} ${host} 端口 ${port}`
      + (address.remote ? '，档案已显式启用其他监听地址。' : '。'));
    console.log(`The console is listening on ${tls ? 'HTTPS' : 'HTTP'} ${host} port ${port}.`
      + (address.remote ? ' The profile explicitly enables a non-default listen address.' : ''));
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
}

if (require.main === module) {
  try {
    start();
  } catch (error) {
    if (error.missingRouting) {
      console.error(`控制台缺少模块 ${error.missingRouting.join('、')}，请重新获取同版本完整发行包。`);
      console.error('Restore the listed modules from a complete release of the same version.');
    } else if (error instanceof SelectionError) {
      console.error(error.message);
      console.error('Check the deployment selection and AGENT_DEPLOY_SELECTION_FILE. The file must contain a valid JSON object.');
    } else if (error.code === runtimeName('instanceLockError')) {
      console.error('已有实例占用控制台锁，请先确认原控制台状态，停止原实例后再启动。');
      console.error('Check the existing console instance and stop it before starting another one.');
    } else if (['EACCES', 'EPERM', 'EROFS'].includes(error.code) && error.path
        && (error.path === deployRoot() || error.path.startsWith(deployRoot() + path.sep))) {
      console.error(`部署目录 ${deployRoot()} 无法读写，请检查运行用户和目录权限。`);
      console.error('Check the service account and read/write permissions on the deployment directory.');
    } else {
      console.error('控制台无法启动。请检查部署选择、部署目录、实例锁和监听或引擎档案。');
      console.error('The console could not start. Check the deployment selection, deployment directory, instance lock, and listener or engine profile.');
    }
    process.exitCode = 1;
  }
}

module.exports = { readNames };

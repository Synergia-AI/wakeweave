// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { createAuth } = require('./auth.cjs');
const { runtimeName } = require('../../../core/contracts/runtime-identity.cjs');
const { createAgyPort } = require('./agy-port.cjs');
const { createAgyRpc } = require('./agy-rpc.cjs');
const { agyRoute } = require('./agy-routes.cjs');
const { botLimitsRoutes } = require('./bot-limits-routes.cjs');
const { chainRoutes } = require('./chain-routes.cjs');
const { ConsoleError } = require('./errors.cjs');
const { readDeploymentJson } = require('../../../core/config/deployment-json.cjs');
const { privateDirectory } = require('./files.cjs');
const { createMemoryBackendStatus } = require('./memory-status.cjs');
const { createRequestOrigin } = require('./request-origin.cjs');
const { createHttpHandler } = require('./http.cjs');
const { createRoutingPorts } = require('./routing-ports.cjs');
const { setupRoutes } = require('./setup-routes.cjs');
const { createStationRoutes } = require('./station-routes.cjs');
const { createTelegramSettings, createTelegramSetup } = require('./telegram.cjs');
const { createPreferences, createSetup } = require('./setup.cjs');

function createRedactor() {
  const secrets = new Set();
  const displayFields = new Set(['active', 'id', 'station', 'label', 'baseUrl', 'apiStyle', 'keyHint', 'model', 'models',
    'username', 'names']);
  function redact(value, display = false) {
    if (typeof value === 'string') {
      if (!display) return value;
      for (const secret of secrets) value = value.replaceAll(secret, '[redacted]');
      return value;
    }
    if (Array.isArray(value)) return value.map(item => redact(item, display));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item, display || displayFields.has(key))]));
  }
  return {
    redact,
    remember(value) { if (typeof value === 'string' && value) secrets.add(value); },
  };
}

function createDispatch({ auth, setup, preferences, routing, setTelegram, telegramSettings, personas, engine, agy,
  memoryStatus, botLimits, remember }) {
  const { stations, chains } = routing;
  const personaPath = '/persona';
  // 线路删除与链引用共用队列。向导写入也在同一队列内，完成请求看到一致的进度。
  let tail = Promise.resolve();
  function serial(run) {
    return context => {
      const result = tail.then(() => run(context));
      tail = result.catch(() => {});
      return result;
    };
  }

  function mark(id, operation) {
    return serial(async context => {
      const result = await operation(context);
      setup.mark(id);
      return result;
    });
  }

  const stationRoutes = createStationRoutes({ stations, remember, serial });

  const publicRoutes = {
    'GET /session': ({ session }) => ({
      authenticated: session?.type === 'admin',
      sessionType: session?.type ?? 'guest',
      passwordSet: auth.passwordSet(),
      setupComplete: setup.complete(),
      csrfToken: session?.csrf ?? null,
      locale: preferences.get(),
      ...(botLimits && { botLimitsEnabled: true }),
    }),
    'POST /setup/claim': ({ body, response, connection }) =>
      auth.claim(body, response, connection.secure, connection.address),
    'POST /auth/password': ({ body, session, response, connection }) =>
      auth.setPassword(body, session, response, connection.secure),
    'POST /auth/login': ({ body, response, connection }) =>
      auth.login(body, connection.address, response, connection.secure),
  };

  const adminRoutes = {
    'POST /auth/logout': ({ session, response, connection }) =>
      auth.logout(session, response, connection.secure),
    ...setupRoutes({ setup, agy, setTelegram, remember, serial, mark }),
    'GET /telegram': () => telegramSettings.get(),
    'PUT /telegram': serial(({ body }) => telegramSettings.set(body)),
    ...stationRoutes.routes,
    ...chainRoutes(chains, mark),
    [`GET ${personaPath}`]: () => personas.get(),
    [`POST ${personaPath}`]: serial(({ body }) => personas.create(body)),
    [`PUT ${personaPath}/active`]: mark('persona', ({ body }) => personas.activate(body)),
    'GET /engine/status': () => engine.status(),
    'GET /memory/status': () => memoryStatus(),
    'POST /engine/restart': serial(() => engine.restart()),
    'PUT /preferences': ({ body }) => preferences.set(body),
    ...botLimitsRoutes(botLimits),
  };

  return (method, route, session) => {
    const address = `${method} ${route}`;
    if (Object.hasOwn(publicRoutes, address)) return publicRoutes[address];
    if (session?.type !== 'admin') throw new ConsoleError('unauthenticated');
    if (Object.hasOwn(adminRoutes, address)) return adminRoutes[address];
    if (route === '/agy' || route.startsWith('/agy/')) {
      const endpoint = agyRoute(method, route, agy);
      if (endpoint) return endpoint;
    }
    const stationEndpoint = stationRoutes.match(method, route);
    if (stationEndpoint) return stationEndpoint;
    throw new ConsoleError('not_found');
  };
}

function createConsoleServer({
  root, webRoot, personas, stations, chains, telegram, engine, botLimits, tls, trustedProxies, publicOrigin,
  agy = createAgyPort(createAgyRpc({ socketPath: path.join(root, runtimeName('engineSocketFile')) }),
    () => readDeploymentJson(path.join(root, 'config.json'))),
  memoryStatus = createMemoryBackendStatus({ root }),
  now = Date.now, log = console.log, logError = console.error,
}) {
  const requestOrigin = createRequestOrigin({ trustedProxies, publicOrigin });
  const directory = privateDirectory(path.join(root, 'console'));
  const redactor = createRedactor();
  const auth = createAuth({ directory, now, logError, setupCode(code, event) {
    redactor.remember(code);
    if (event) log(event === 'updated' ? '已更新控制台领取码。' : '已生成控制台领取码。');
  } });
  const routing = createRoutingPorts({ stations, chains });
  const setup = createSetup({ root, directory, stations: routing.stations, engine });
  const preferences = createPreferences(directory);
  const dispatch = createDispatch({ auth, setup, preferences, routing, personas, engine, agy, memoryStatus, botLimits,
    setTelegram: createTelegramSetup({ root, telegram }), telegramSettings: createTelegramSettings(root),
    remember: redactor.remember });
  const handler = createHttpHandler({ webRoot: fs.realpathSync(webRoot), dispatch, auth,
    requestOrigin, redact: redactor.redact, logError });
  const options = { headersTimeout: 10_000, requestTimeout: 30_000 };
  const server = tls ? https.createServer({ ...options, ...tls }, handler) : http.createServer(options, handler);
  server.once('close', () => {
    try {
      auth.flush();
    } catch {
      logError('会话续期写入失败。');
    }
  });
  return server;
}

function consoleAddress(config = {}) {
  const { host = '127.0.0.1', port = 8787, allowRemote = false } = config;
  if (typeof host !== 'string' || !/^[a-zA-Z0-9.:-]+$/u.test(host)
      || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('控制台监听档案无效');
  }
  const remote = host !== '127.0.0.1';
  if (remote && allowRemote !== true) throw new Error('控制台监听其他地址需要在档案中设置 allowRemote: true');
  return { host, port, remote };
}

module.exports = { createConsoleServer, consoleAddress };

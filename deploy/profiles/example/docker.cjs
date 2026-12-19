// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const path = require('node:path');
const { BOT_API_ORIGIN } = require('../../../channels/telegram/transport/bot-api-origin.cjs');
const { deployRoot } = require('../../../core/config/deploy-root.js');
const { deployProfile: example } = require('./index.cjs');

const domain = process.env.DOMAIN;
const publicOrigin = domain ? `https://${domain}` : undefined;
const proxy = process.env.CONSOLE_TRUSTED_PROXY;
const telegramApiBase = process.env.CONSOLE_TELEGRAM_API_BASE || BOT_API_ORIGIN;

module.exports = {
  deployProfile: {
    ...example,
    paths: Object.fromEntries(Object.entries(example.paths).map(([name, value]) =>
      [name, name !== 'telegramBotLimitsFile' && value.startsWith('/srv/example/')
        ? path.join(deployRoot(), value.slice('/srv/example/'.length)) : value])),
    endpoints: { ...example.endpoints, telegramApi: telegramApiBase },
    console: {
      ...example.console,
      host: '0.0.0.0',
      allowRemote: true,
      ...(process.env.CONSOLE_PORT && { port: Number(process.env.CONSOLE_PORT) }),
      publicOrigin,
      localOnly: !domain,
      trustedProxies: domain && proxy ? [proxy] : [],
      telegramApiBase,
      engine: { adapter: 'supervisor', socketPath: process.env.CONSOLE_SUPERVISOR_SOCKET },
    },
  },
};

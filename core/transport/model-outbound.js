// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { installedDeployProfile } = require('../contracts/deploy-profile.js');
const { createHttpTransport } = require('./http-transport.js');
const { createModelAddressPolicy, hostname, modelUrl } = require('./model-addresses.js');
const { readModelText, readModelJson, readModelEventStream, readModelTextWithSseMeter } = require('./model-response-body.js');

const MiB = 1024 * 1024;
const defaultLimits = Object.freeze({ verificationBytes: MiB, errorBytes: MiB, responseBytes: 32 * MiB, streamFrameBytes: 8 * MiB });
const standardHttp = Object.freeze({ connectTimeout: 10000, headersTimeout: 300000, bodyTimeout: 300000, keepAliveTimeout: 4000 });
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const scope = new AsyncLocalStorage();
const deploymentPolicies = new WeakMap();
let defaultPolicy;

function blockedRedirect() {
  return Object.assign(new Error('模型出站策略拒绝跨源重定向'), { code: 'MODEL_REDIRECT_BLOCKED' });
}

function createModelOutbound(settings = {}, { env = process.env, resolve, log = console.log, fetch = (...args) => globalThis.fetch(...args) } = {}) {
  const { allowHosts = [], allowEnvironmentHosts = [], redirects = 'same-origin', verificationRedirects = redirects } = settings;
  if (!Array.isArray(allowHosts) || !Array.isArray(allowEnvironmentHosts)
      || ![redirects, verificationRedirects].every(mode => ['same-origin', 'follow', 'manual'].includes(mode))) {
    throw new TypeError('模型出站主机或重定向策略无效');
  }
  const deploymentHosts = allowEnvironmentHosts.flatMap(name => {
    const value = env[name];
    try { return value ? [hostname(modelUrl(value))] : []; } catch { return []; }
  });
  const addresses = createModelAddressPolicy([...allowHosts, ...deploymentHosts], resolve);
  const limits = Object.fromEntries(Object.entries(defaultLimits).map(([key, fallback]) => {
    const value = settings[key] ?? fallback;
    if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`模型出站字节预算无效：${key}`);
    return [key, value];
  }));
  const transports = new WeakMap();
  function dispatcher(settings) {
    if (!transports.has(settings)) transports.set(settings, createHttpTransport(settings, { lookup: addresses.lookup }));
    return transports.get(settings);
  }

  return Object.freeze({
    async request(input, init, mode) {
      const initial = modelUrl(input);
      addresses.checkLiteral(initial);
      const rule = mode === 'verify' ? verificationRedirects : redirects;
      const transport = dispatcher(init?.dispatcher?.policy ?? standardHttp);
      function inspectRedirect(origin, response, path) {
        const location = response.headers.location;
        if (!redirectStatuses.has(response.statusCode) || location === undefined) return;
        const target = modelUrl(new URL(location, origin.origin + path));
        if (rule === 'same-origin' && target.origin !== origin.origin) {
          throw blockedRedirect();
        }
        addresses.checkLiteral(target);
        if (rule === 'follow') log(`[model-outbound] ${origin.origin} -> ${target.origin} HTTP ${response.statusCode}`);
      }
      try {
        return await fetch(input, { ...init, redirect: rule === 'manual' ? 'manual' : 'follow', dispatcher: {
          dispatch(options, handler) {
            const target = modelUrl(options.origin);
            if (rule === 'same-origin' && target.origin !== initial.origin) throw blockedRedirect();
            addresses.checkLiteral(target);
            return transport.dispatch(options, handler, rule === 'manual' ? undefined : inspectRedirect);
          },
        } });
      } catch (error) {
        if (['MODEL_ADDRESS_BLOCKED', 'MODEL_REDIRECT_BLOCKED'].includes(error.cause?.code)) throw error.cause;
        throw error;
      }
    },
    readJson: (response, mode) => readModelJson(response, mode === 'verify' ? limits.verificationBytes
      : response.ok === false ? limits.errorBytes : limits.responseBytes),
    readText: response => readModelText(response, response.ok === false ? limits.errorBytes : limits.responseBytes),
    readChatBody: response => readModelTextWithSseMeter(response, response.ok === false ? limits.errorBytes : limits.responseBytes, limits.streamFrameBytes),
    readStream: (response, feedLine) => readModelEventStream(response, limits.responseBytes, limits.streamFrameBytes, feedLine),
  });
}

function currentModelOutbound() {
  const active = scope.getStore();
  if (active) return active;
  const profile = installedDeployProfile();
  if (!profile?.modelOutbound) return defaultPolicy ??= createModelOutbound();
  if (!deploymentPolicies.has(profile)) deploymentPolicies.set(profile, createModelOutbound(profile.modelOutbound));
  return deploymentPolicies.get(profile);
}

function withModelOutbound(outbound, operation) {
  return outbound ? scope.run(outbound, operation) : operation();
}

module.exports = { createModelOutbound, currentModelOutbound, withModelOutbound };

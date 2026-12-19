// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');
const { settingsForBase } = require('../../core/config/memory-backend.js');
const { probeHealth } = require('./memory-health.js');
const { pendingWrite, writeReceipt } = require('./memory-write-receipt.js');
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');
const { GROUP_CONTEXT_UNCONFIRMED, normalizeHubContext } = require('./memory-context.js');

const EFFECTIVE_CONTEXT_HEADER = 'x-hub-effective-context';

function recallAdapterFor(base) {
  return settingsForBase(base).adapter || runtimeName('recallAdapter');
}

// 旧入口也按配对地址取配置，不允许把凭据转发给别的服务。
function hubFetch(method, base, pathname, options) {
  return request(settingsForBase(base), globalThis.fetch, method, pathname, options);
}

async function request(settings, fetchImpl, method, pathname, {
  body = null, timeoutMs, context = null, recallAdapter = null, readSignal = null,
} = {}) {
  const { baseUrl: base, principal, internal, token } = settings;
  const headers = {
    ...(principal && { 'X-Hub-Principal': principal }),
    'Content-Type': 'application/json',
  };
  if (context) headers['X-Hub-Context'] = context;
  if (recallAdapter) headers['X-Hub-Recall-Adapter'] = recallAdapter;
  if (token && pathname.startsWith('/')) headers.Authorization = 'Bearer ' + token;
  const res = await fetchImpl(base + pathname, {
    method,
    headers,
    ...(!internal ? { redirect: 'error' } : {}),
    body: body === null ? undefined : JSON.stringify(body),
    signal: readSignal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), readSignal]) : AbortSignal.timeout(timeoutMs),
  });
  if (!internal && context?.startsWith('group:') && res.headers?.get(EFFECTIVE_CONTEXT_HEADER) !== context) {
    // 旧服务缺少确认，重复或不符的场景也无法证明这份回包按群权限过滤过。
    await res.body?.cancel().catch(() => {});
    return { status: res.status, data: null, contextConfirmed: false };
  }
  const data = await res.json().catch(error => {
    if (readSignal?.aborted) throw readSignal.reason || error;
    return null;
  });
  return { status: res.status, data };
}

// 编码兜底：外部传进来的串可能自带孤立代理（别处 slice 过的残段）。
// toWellFormed()（ES2024 / Node 20+）把落单代理换成 U+FFFD，保证 encode 不抛。
function toWellFormedSafe(text) {
  const s = String(text || '');
  return typeof s.toWellFormed === 'function'
    ? s.toWellFormed()
    // 老版本 Node 的退路：剥掉任何落单的代理码元
    : s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
}

// 查询串统一走 URLSearchParams，不再手工拼 encodeURIComponent
function buildSearchPath(params) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) sp.set(k, toWellFormedSafe(v));
  return `/api/search?${sp.toString()}`;
}

function createHttpService(settings, fetchImpl, identity) {
  const adapter = settings.adapter || (identity ? identity.recallAdapter ?? 'engine_bridge' : runtimeName('recallAdapter'));
  const watchEndpoint = identity?.ownerWatchEndpoint || runtimeName('ownerWatchEndpoint');
  const send = (method, path, options) => request(settings, fetchImpl || globalThis.fetch, method, path, options);
  function scoped(method, path, options) {
    const context = normalizeHubContext(options?.context);
    if (!context) throw new TypeError('缺少合法的请求语境');
    return send(method, path, { timeoutMs: 15000, ...options, context });
  }
  return Object.freeze({
    type: 'http',
    base: settings.baseUrl,
    principal: settings.principal,
    adapter,
    health: () => probeHealth(settings, fetchImpl || globalThis.fetch),
    search(params, options) {
      const q = toWellFormedSafe(params.q);
      const full = { ...params, q };
      return Array.from(q).length > 300 || full.context_lines
        ? scoped('POST', '/api/search', { ...options, body: full })
        : scoped('GET', buildSearchPath(full), options);
    },
    get(id, options) {
      if (!Number.isSafeInteger(id) || id <= 0) throw new TypeError('无效记忆编号');
      return scoped('GET', '/api/memories/' + id, options);
    },
    watch(params, options) {
      return scoped('GET', watchEndpoint + '?' + new URLSearchParams(params), options);
    },
    receipt(id, body) {
      if (!Number.isInteger(id) || id <= 0) throw new TypeError('无效召回编号');
      const configured = Number(settings.receiptTimeoutMs);
      const receiptTimeoutMs = Number.isFinite(configured) && configured > 0 ? configured : (settings.internal ? 4000 : 750);
      return send('POST', '/api/recall-traces/' + id + '/receipts', { body, timeoutMs: receiptTimeoutMs });
    },
    async remember(body, { context, heartbeat, log = console.log }) {
      let result;
      try {
        const { status, data, contextConfirmed } = await scoped('POST', '/api/memories',
          { body, timeoutMs: 120000, context });
        result = contextConfirmed === false ? pendingWrite(`HTTP ${status}，${GROUP_CONTEXT_UNCONFIRMED}`)
          : writeReceipt(status, data, heartbeat);
      } catch (error) {
        log(`[hub-memory] remember failed: ${diagnosticError(error)}`);
        result = pendingWrite(`记忆库暂时不可用：${error.message}`);
      }
      return result.writeOutcome ? result : { writeOutcome: 'unknown', ...result };
    },
  });
}

module.exports = { createHttpService, hubFetch, recallAdapterFor };

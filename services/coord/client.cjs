// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// 各桥共用的协调客户端。负责认证 JSON 请求、按时限结束调用，并区分不可达和服务拒绝。
//   COORD_UNAVAILABLE —— 连不上 / 超时 / 5xx：调用方按各自机制的断线策略处理
//   CoordError(status, code) —— 4xx：语义性拒绝（FENCED / *_CONFLICT / NOT_FOUND …），永远不该重试同一请求
// 协调服务 URL 环境变量指向回环入口。同机直连，异机客户端经既有 SSH 隧道访问。
// 另一环境变量指定权限为 0600 的凭据文件。
const deployment = require('./load-deployment.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_URL = deployment.clientUrl;
const DEFAULT_TOKEN_FILE = path.join(os.homedir(), deployment.clientTokenDir, 'coord.token');

function coordEnv(suffix) {
  return process.env[`PROJECT_${suffix}`] || process.env[deployment.environmentPrefix + suffix];
}

class CoordError extends Error {
  constructor(status, code, message, extra = {}) { super(message || code); this.name = 'CoordError'; this.status = status; this.code = code; Object.assign(this, extra); }
}
class CoordUnavailable extends Error {
  constructor(message, cause) { super(message); this.name = 'CoordUnavailable'; this.code = 'COORD_UNAVAILABLE'; if (cause) this.cause = cause; }
}

function readToken(file) {
  const value = fs.readFileSync(file, 'utf8').trim();
  if (value.length < 32 || /\s/.test(value)) throw new Error(`coord token in ${file} is invalid`);
  return value;
}

function createCoordClient({
  baseUrl = coordEnv('COORD_URL') || DEFAULT_URL,
  tokenFile = coordEnv('COORD_TOKEN_FILE') || DEFAULT_TOKEN_FILE,
  token = null,
  principal = coordEnv('COORD_PRINCIPAL') || 'unknown',
  host = coordEnv('COORD_HOST') || os.hostname(),
  timeoutMs = 8000,
  fetchImpl = globalThis.fetch,
} = {}) {
  const base = String(baseUrl).replace(/\/+$/, '');
  let cachedToken = token;
  const headers = () => {
    if (!cachedToken) cachedToken = readToken(tokenFile);
    return { Authorization: `Bearer ${cachedToken}`, 'Content-Type': 'application/json', 'X-Coord-Principal': principal, 'X-Coord-Host': host };
  };
  // 连接级错误（服务刚重启、keep-alive 旧 socket 被断）重试一次：所有写操作都以 key/token/idemKey 幂等，重放不会双写；
  // 超时不重试——请求可能已被处理，由各机制自己的语义（围栏/幂等键）兜底。
  const connectionLevel = (error) => ['ECONNRESET', 'EPIPE', 'ECONNREFUSED', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT', 'UND_ERR_DESTROYED'].includes(error?.cause?.code || error?.code);
  async function request(method, pathname, body = undefined, { timeoutMs: perCall = timeoutMs } = {}) {
    let res;
    for (let attempt = 0; ; attempt += 1) {
      try {
        res = await fetchImpl(base + pathname, { method, headers: headers(), body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(perCall) });
        break;
      } catch (error) {
        if (attempt === 0 && connectionLevel(error)) { await new Promise((r) => setTimeout(r, 150)); continue; }
        throw new CoordUnavailable(error.name === 'TimeoutError' ? '协调请求超时' : '协调连接不可用');
      }
    }
    let data = null;
    try { data = await res.json(); } catch (_) { /* 非 JSON 视为坏响应 */ }
    if (res.status >= 500 || data === null) throw new CoordUnavailable(`coord ${method} HTTP ${res.status}`);
    if (!res.ok) throw new CoordError(res.status, data?.error?.code || `HTTP_${res.status}`, '协调请求被拒绝', { holder: data?.error?.holder });
    return data;
  }
  const isUnavailable = (error) => error && error.code === 'COORD_UNAVAILABLE';
  return {
    baseUrl: base, principal, host, request, isUnavailable,
    health: () => request('GET', '/v1/health'),
    // flow
    flow: (after = -1, waitMs = 0) => request('GET', `/v1/flow?after=${after}&waitMs=${waitMs}`, undefined, { timeoutMs: waitMs + timeoutMs }),
    flowLimit: (chatId) => request('GET', `/v1/flow/limit/${chatId}`),
    flowCommand: (body) => request('POST', '/v1/flow/command', body),
    ackText: (key, text) => request('PUT', `/v1/flow/ack/${key}/text`, { text }),
    ackClaim: (key, actorId, leaseMs) => request('POST', `/v1/flow/ack/${key}/claim`, { actorId, leaseMs }),
    ackRenew: (key, token, leaseMs) => request('POST', `/v1/flow/ack/${key}/renew`, { token, leaseMs }),
    ackComplete: (key, token, receipt) => request('POST', `/v1/flow/ack/${key}/complete`, { token, receipt }),
    ackFail: (key, token, detail) => request('POST', `/v1/flow/ack/${key}/fail`, { token, ...detail }),
    ackGet: (key) => request('GET', `/v1/flow/ack/${key}`),
    ackRecoverable: () => request('GET', '/v1/flow/ack'),
    // rate limit
    // 调用方可为重试沿用一个 requestId。仅在未传时生成新值。
    rateAcquire: (chatId, body) => request('POST', `/v1/ratelimit/${chatId}/acquire`, { ...body, requestId: body?.requestId || require('node:crypto').randomUUID() }, { timeoutMs: (body?.waitMs || 0) + timeoutMs }),
    rateRenew: (chatId, token, leaseMs) => request('POST', `/v1/ratelimit/${chatId}/renew`, { token, leaseMs }),
    rateSent: (chatId, token) => request('POST', `/v1/ratelimit/${chatId}/sent`, { token }),
    rateRelease: (chatId, token) => request('POST', `/v1/ratelimit/${chatId}/release`, { token }),
    rateGet: (chatId) => request('GET', `/v1/ratelimit/${chatId}`),
    // migration
    migrationRecord: (body) => request('POST', '/v1/migration', body),
    migrationList: () => request('GET', '/v1/migration'),
    migrationClaim: (pair, actorId, leaseMs) => request('POST', `/v1/migration/${encodeURIComponent(pair)}/claim`, { actorId, leaseMs }),
    migrationDelivered: (pair, token, detail) => request('POST', `/v1/migration/${encodeURIComponent(pair)}/delivered`, { token, detail }),
    migrationFail: (pair, token, detail) => request('POST', `/v1/migration/${encodeURIComponent(pair)}/fail`, { token, ...detail }),
    migrationRelease: (pair, token) => request('POST', `/v1/migration/${encodeURIComponent(pair)}/release`, { token }),
    // downtime control
    controlIssue: (target, body) => request('POST', `/v1/control/${target}/commands`, body),
    controlPoll: (target, after = 0, waitMs = 0, limit = 50) => request('GET', `/v1/control/${target}/commands?after=${after}&waitMs=${waitMs}&limit=${limit}`, undefined, { timeoutMs: waitMs + timeoutMs }),
    controlGet: (seq, waitFor = null, waitMs = 0) => request('GET', `/v1/control/commands/${seq}?${waitFor ? `waitFor=${waitFor}&` : ''}waitMs=${waitMs}`, undefined, { timeoutMs: waitMs + timeoutMs }),
    controlReceipt: (seq, stage, detail) => request('POST', `/v1/control/commands/${seq}/receipt`, { stage, detail }),
    controlLatest: (target, kind = null) => request('GET', `/v1/control/${target}/latest${kind ? `?kind=${kind}` : ''}`),
    audit: (limit = 100) => request('GET', `/v1/audit?limit=${limit}`),
  };
}

module.exports = { createCoordClient, CoordError, CoordUnavailable, DEFAULT_URL, DEFAULT_TOKEN_FILE };

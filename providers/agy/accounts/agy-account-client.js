// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/**
 * 换号小帮手的客户端（多号自动换号）。照 agy-rewind-client.js 的写法：连它的 unix socket，写一行 JSON，读一行 JSON，关掉。
 *
 * 请求：{"v":1,"op":"switch","to":"acct2"}\n 或 {"v":1,"op":"status"}\n 或 {"v":1,"op":"usage"}\n（额度读数）
 * 回复：{"ok":true,"active":"acct2","previous":"acct1","ms":2300}\n  /  {"ok":true,"active":"acct1","ms":3}\n（status）
 *       / {"ok":true,"account":"acct1","groups":[…],"ms":4100}\n（usage：groups 是 agy /usage 报告里 command.data.groups 原样）
 *       或 {"ok":false,"reason":"acp-busy"}\n
 * 回复里没有任何令牌内容，这里也不记任何凭据。
 *
 * 超时、连不上、回复不是合法 JSON 一律 resolve 成 { ok:false, reason }，绝不抛。
 */

const net = require('node:net');

const DEFAULT_TIMEOUT_MS = 45000;
const MAX_REPLY_BYTES = 16 * 1024;
const ACCOUNT_ID_RE = /^[a-z0-9_-]{1,32}$/;

// 未知说明可能包含子进程输出，面板重读旧号池时也用同一组类别。
const knownReasons = new Set([
  'not-in-pool', 'switch-in-progress', 'busy', 'acp-busy', 'stopped', 'bad-account-id',
  'no-such-account', 'account-incomplete', 'no-active-marker', 'install-failed', 'main-account',
  'no-credentials', 'spawn-failed', 'timeout', 'bad-request', 'internal', 'not-json', 'not-usage',
  'bad-result', 'account-mismatch', 'no-socket-path', 'helper-refused', 'reply-too-long', 'bad-reply:not-json',
  'bad-reply:not-object', 'closed-without-reply', 'disabled', 'no-account', 'RESOURCE_EXHAUSTED',
]);

function accountFailure(reason) {
  if (knownReasons.has(reason)) return reason;
  if (typeof reason === 'string') {
    if (/^(?:timeout:\d{1,8}ms|exit:-?\d{1,3})$/u.test(reason)) return reason;
    if (/^(?:socket-error|connect-failed):(?:ENOENT|EACCES|EPERM|ECONNREFUSED|ECONNRESET|ETIMEDOUT|error)$/u.test(reason)) return reason;
  }
  return 'helper-refused';
}

function request(socketPath, body, timeoutMs) {
  return new Promise((resolve) => {
    if (typeof socketPath !== 'string' || !socketPath) { resolve({ ok: false, reason: 'no-socket-path' }); return; }
    const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;
    const startedAt = Date.now();
    let settled = false;
    let buf = '';
    let socket = null;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (socket) {
        try { socket.removeAllListeners('data'); } catch (_) { /* ignore */ }
        try { socket.destroy(); } catch (_) { /* ignore */ }
      }
      resolve(value);
    };
    timer = setTimeout(() => finish({ ok: false, reason: `timeout:${limit}ms` }), limit);
    timer.unref?.();
    try {
      socket = net.createConnection({ path: socketPath });
    } catch (error) {
      finish({ ok: false, reason: `connect-failed:${error?.code || 'error'}` });
      return;
    }
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify({ v: 1, ...body })}\n`));
    socket.on('data', (chunk) => {
      buf += chunk;
      const at = buf.indexOf('\n');
      if (at < 0) {
        if (Buffer.byteLength(buf, 'utf8') > MAX_REPLY_BYTES) finish({ ok: false, reason: 'reply-too-long' });
        return;
      }
      let reply;
      try { reply = JSON.parse(buf.slice(0, at).trim()); } catch (_) { finish({ ok: false, reason: 'bad-reply:not-json' }); return; }
      if (!reply || typeof reply !== 'object' || Array.isArray(reply)) { finish({ ok: false, reason: 'bad-reply:not-object' }); return; }
      if (reply.ok === true) {
        finish({ ...reply, ok: true, ms: Number.isFinite(Number(reply.ms)) ? Number(reply.ms) : Date.now() - startedAt });
        return;
      }
      finish({ ...reply, ok: false, reason: accountFailure(reply.reason) });
    });
    socket.on('error', (error) => finish({ ok: false, reason: `socket-error:${error?.code || 'error'}` }));
    socket.on('close', () => finish({ ok: false, reason: 'closed-without-reply' }));
  });
}

/** 请小帮手把现役凭据换成 to 号的。 */
function requestAccountSwitch({ socketPath, to, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (typeof to !== 'string' || !ACCOUNT_ID_RE.test(to)) return Promise.resolve({ ok: false, reason: 'bad-account-id' });
  return request(socketPath, { op: 'switch', to }, timeoutMs);
}

/**
 * 请小帮手查一次现役号的额度（它在隔离目录里跑官方 agy 的 /usage；命令写死在小帮手里，请求里只有操作名）。
 * 小帮手自己的总超时是 40 秒，这里等得比它长一点。
 */
function requestAccountUsage({ socketPath, timeoutMs = 50000 } = {}) {
  return request(socketPath, { op: 'usage' }, timeoutMs);
}

/** 问小帮手现在现役的是哪个号。 */
function requestAccountStatus({ socketPath, timeoutMs = 10000 } = {}) {
  return request(socketPath, { op: 'status' }, timeoutMs);
}

module.exports = { accountFailure, requestAccountSwitch, requestAccountStatus, requestAccountUsage, ACCOUNT_ID_RE };

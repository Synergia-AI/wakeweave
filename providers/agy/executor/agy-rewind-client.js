// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/**
 * 撤回小帮手的客户端（阶段 3 第一段）。
 *
 * ACP 协议里没有撤回。撤回靠另一个小帮手进程：它以隔离用户身份打开 agy 的界面，按 /rewind 把窗退回到
 * 「这一轮第一条 prompt 之前」。引擎这边只管：连它的 unix socket，写一行请求，读一行回复，关掉。
 *
 * 请求：{"v":1,"sessionId":"…","heads":["…","…"]}\n
 *   heads：这一轮按发送顺序送进窗里的每条 prompt 的开头（promptHead：去掉所有空白字符后的前 40 个字符）。
 * 回复：{"ok":true,"removed":2,"ms":9800} 或 {"ok":false,"reason":"…"}
 *
 * 超时、连不上、回复不是合法 JSON 一律 resolve 成 { ok:false, reason }，绝不抛。
 */

const net = require('node:net');
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const PROMPT_HEAD_CHARS = 40;
const DEFAULT_TIMEOUT_MS = 45000;
// 回复一行不会很长；超过这个数还没见到换行就当坏回复，免得对面乱写把内存吃满
const MAX_REPLY_BYTES = 64 * 1024;

/** 一条 prompt 的「开头」：去掉所有空白字符后的前 40 个字符（按码点数，不按 UTF-16 单元，免得把汉字以外的字切半）。 */
function promptHead(text) {
  const compact = String(text ?? '').replace(/\s+/gu, '');
  return Array.from(compact).slice(0, PROMPT_HEAD_CHARS).join('');
}

/**
 * 请小帮手把 sessionId 那扇窗撤回到 heads[0] 那条 prompt 之前。
 * @returns {Promise<{ok:true, removed?:number, ms?:number} | {ok:false, reason:string}>}
 */
function requestRewind({ socketPath, sessionId, heads, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    if (typeof socketPath !== 'string' || !socketPath) { resolve({ ok: false, reason: 'no-socket-path' }); return; }
    if (typeof sessionId !== 'string' || !sessionId) { resolve({ ok: false, reason: 'no-session-id' }); return; }
    if (!Array.isArray(heads) || !heads.length) { resolve({ ok: false, reason: 'no-heads' }); return; }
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
      finish({ ok: false, reason: `connect-failed:${error?.code || error?.message || 'error'}` });
      return;
    }
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      const line = `${JSON.stringify({ v: 1, sessionId, heads: heads.map((h) => String(h)) })}\n`;
      socket.write(line);
    });
    socket.on('data', (chunk) => {
      buf += chunk;
      const at = buf.indexOf('\n');
      if (at < 0) {
        if (Buffer.byteLength(buf, 'utf8') > MAX_REPLY_BYTES) finish({ ok: false, reason: 'reply-too-long' });
        return;
      }
      const raw = buf.slice(0, at).trim();
      let reply;
      try { reply = JSON.parse(raw); } catch (_) { finish({ ok: false, reason: 'bad-reply:not-json' }); return; }
      if (!reply || typeof reply !== 'object' || Array.isArray(reply)) { finish({ ok: false, reason: 'bad-reply:not-object' }); return; }
      if (reply.ok === true) {
        finish({ ...reply, ok: true, ms: Number.isFinite(Number(reply.ms)) ? Number(reply.ms) : Date.now() - startedAt });
        return;
      }
      finish({ ...reply, ok: false, reason: typeof reply.reason === 'string' && reply.reason ? reply.reason : 'helper-refused' });
    });
    socket.on('error', (error) => finish({ ok: false, reason: `socket-error:${error?.code || error?.message || 'error'}` }));
    socket.on('close', () => finish({ ok: false, reason: 'closed-without-reply' }));
  });
}

// 撤回响应进入日志、状态与回合归档之前，只保留协议中的原因和计数。
const rewindReasons = new Set([
  'bad-session-id', 'bad-heads', 'no-such-conversation', 'tui-not-ready', 'tui-not-found',
  'picker-not-open', 'picker-layout', 'cursor-not-on-first', 'picker-did-not-close',
  'verify-tui-not-ready', 'verify-picker-not-open', 'busy', 'internal', 'tmux-timeout',
  'no-socket-path', 'no-session-id', 'no-heads', 'reply-too-long', 'bad-reply:not-json',
  'bad-reply:not-object', 'closed-without-reply', 'helper-down',
]);

function rewindReason(reason) {
  if (rewindReasons.has(reason)) return reason;
  if (typeof reason === 'string') {
    if (/^(?:only-\d{1,8}-entries|head-mismatch-\d{1,8}|count-\d{1,8}-to-\d{1,8}-expected-\d{1,8}|timeout:\d{1,8}ms)$/u.test(reason)) return reason;
    if (/^(?:socket-error|connect-failed):(?:ENOENT|EACCES|EPERM|ECONNREFUSED|ECONNRESET|ETIMEDOUT)$/u.test(reason)) return reason;
    if (/^(?:bad-request|error):(?:ValueError|TypeError|JSONDecodeError|OSError|RuntimeError|TimeoutError)$/u.test(reason)) return reason;
  }
  return 'helper-refused';
}

async function rewindForTurn(request) {
  try {
    const reply = await request();
    if (!reply || typeof reply !== 'object') return { ok: false, reason: 'rewind-bad-result' };
    if (reply.ok !== true) return { ok: false, reason: rewindReason(reply.reason) };
    const { removed, ms } = reply;
    return { ok: true, removed: Number.isSafeInteger(removed) && removed >= 0 ? removed : undefined,
      ms: Number.isFinite(ms) && ms >= 0 ? ms : undefined };
  } catch (error) {
    return { ok: false, reason: `rewind-threw:${diagnosticError(error)}` };
  }
}

module.exports = { requestRewind, promptHead, PROMPT_HEAD_CHARS, rewindForTurn };

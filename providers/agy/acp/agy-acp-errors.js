// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// AgyUnavailableError 的 code，按传输方式分两套（同一族、可区分）：
//   spawnFailed = 从没起来过（spawn 失败 / socket 连不上：被拒、路径不存在、超时）
//   startFailed = 起来了但 initialize 前后就没了
//   exited      = 就绪之后进程退出 / 连接被对端关闭或出错
//   stopped     = 调用方 stop() 引起
//   pipeClosed  = 写的时候发现管道/连接已经不可写
const UNAVAILABLE_CODES = {
  spawn: {
    spawnFailed: 'AGY_SPAWN_FAILED', startFailed: 'AGY_START_FAILED', exited: 'AGY_EXITED',
    stopped: 'AGY_STOPPED', pipeClosed: 'AGY_PIPE_CLOSED',
  },
  unix: {
    spawnFailed: 'AGY_CONNECT_FAILED', startFailed: 'AGY_SOCKET_START_FAILED', exited: 'AGY_SOCKET_CLOSED',
    stopped: 'AGY_SOCKET_STOPPED', pipeClosed: 'AGY_SOCKET_NOT_WRITABLE',
  },
};

// ---------- 错误类型 ----------

class AgyError extends Error {
  constructor(message, { code = 'AGY_ERROR', raw = null, phase = 'running', cause, hint = null } = {}) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.raw = raw;          // 原文：{ error?: JSON-RPC error 对象, stderr?: 这次请求期间的 stderr 尾巴, exitCode?, signal? }（邮箱已打码）
    this.phase = phase;      // 'start' = start() 里失败（从没起来过）；'running' = 起来之后
    this.hint = hint;        // 进程退出时从 stderr 猜的原因：'auth' | 'quota' | 'busy' | null
    if (cause) this.cause = cause;
  }
}
class AgyUnavailableError extends AgyError {} // 起不来、进程退出、管道断
class AgyAuthError extends AgyError {}        // 未登录、要求认证、401/403、条款封禁
class AgyQuotaError extends AgyError {}       // 账号额度用尽（换号有用）
class AgyBusyError extends AgyError {}        // 模型拥挤、限流、裸 429（换号没用，短暂缓后自己好）
class AgyTimeoutError extends AgyError {}
class AgyProtocolError extends AgyError {}    // 对方不按协议来、能力缺失、一般 JSON-RPC 错误、调用方用法错

// ---------- 报错分类表 ----------
// 额度和认证报错的真实文案没有实测过（阶段 0 没撞上）。这张表按顺序判：
// 先看 JSON-RPC error.code 里认证那几个，再看 message + data 文本，再看这次请求期间 stderr 的尾巴，最后才看 error.code 是不是 429。
// 改规则只改这里。kind 只能是 'auth'、'quota'、'busy'。
// 分成三类（样本来自社区整理的 agy 报错清单，待第一次真实事件校准，见 test/agy-acp-client.test.cjs）：
//   quota = 这个号的额度用尽（换号有用）；busy = 模型拥挤或限流（换号没用）；auth = 登录失效。
// 顺序要紧：拥挤排在额度前面，所以同时带 capacity 和 exhausted 字样的（MODEL_CAPACITY_EXHAUSTED）归 busy；
// 额度排在限流前面，所以带额度字样的 429 归 quota，只有裸 429（或只有限流字样）才归 busy。
const ERROR_RULES = [
  // ACP 规范里 -32000 就是 auth_required
  { kind: 'auth', rpcCodes: [-32000, 401, 403] },
  { kind: 'busy', pattern: /MODEL_CAPACITY_EXHAUSTED|\bcapacity\b|high traffic|overloaded/i },
  {
    kind: 'quota',
    pattern: /QUOTA_EXHAUSTED|resource[ _-]?exhausted|exhausted your quota|quota|credits? balance is too low|usage limit|limit (has been )?reached|exceeded your|out of credits/i,
  },
  { kind: 'busy', pattern: /RATE_LIMIT_EXCEEDED|rate[ _-]?limit|too many requests|\b429\b/i },
  {
    kind: 'auth',
    pattern: /unauthenticated|unauthori[sz]ed|not (logged|signed) in|log ?in required|please (log|sign) ?in|authenticat(e|ion) (is )?(required|failed|expired)|auth[_ ]required|invalid[_ ]grant|refresh token (has )?(expired|revoked)|(token|credentials?) (has |have )?expired|\b401\b|\b403\b|forbidden|permission[_ ]denied|terms of service|\btos\b|account (has been |is )?(suspended|disabled|banned|blocked|restricted)/i,
  },
  // 文字和 stderr 都没认出来、error.code 是 429：裸 429，按限流算
  { kind: 'busy', rpcCodes: [429], last: true },
];

function classifyText(text) {
  for (const rule of ERROR_RULES) {
    if (rule.pattern && rule.pattern.test(text)) return rule.kind;
  }
  return null;
}

// 断网/DNS/连接中断特征：即使 agy acp 同时吐出 -32000 或 Authentication required，也绝不能当成登录失效。
const NETWORK_ERROR_PATTERN = /ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|fetch failed|dial tcp|socket hang up|network (?:is )?unreachable|could not resolve host|tls handshake timeout|temporary failure in name resolution/i;

function classifyAgyError({ code, message, data } = {}, stderrText = '') {
  let text = String(message || '');
  if (data !== undefined && data !== null) {
    try { text += ' ' + (typeof data === 'string' ? data : JSON.stringify(data)); } catch (_) {}
  }
  if (NETWORK_ERROR_PATTERN.test(text) || (stderrText && NETWORK_ERROR_PATTERN.test(stderrText))) {
    return null;
  }
  const hasCode = code !== undefined && code !== null;
  if (hasCode) {
    for (const rule of ERROR_RULES) {
      if (rule.rpcCodes && !rule.last && rule.rpcCodes.includes(code)) return rule.kind;
    }
  }
  const fromText = classifyText(text) || (stderrText ? classifyText(stderrText) : null);
  if (fromText) return fromText;
  if (hasCode) {
    for (const rule of ERROR_RULES) {
      if (rule.rpcCodes && rule.last && rule.rpcCodes.includes(code)) return rule.kind;
    }
  }
  return null;
}

// ---------- 小工具 ----------

const EMAIL_RE = /([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
function maskEmails(text) {
  return String(text).replace(EMAIL_RE, '$1***@$2');
}
function maskDeep(value) {
  if (value === undefined) return undefined;
  try { return JSON.parse(maskEmails(JSON.stringify(value))); } catch (_) { return null; }
}

module.exports = {
  AgyError, AgyUnavailableError, AgyAuthError, AgyQuotaError, AgyBusyError, AgyTimeoutError, AgyProtocolError,
  ERROR_RULES, UNAVAILABLE_CODES, classifyAgyError, maskEmails, maskDeep,
};

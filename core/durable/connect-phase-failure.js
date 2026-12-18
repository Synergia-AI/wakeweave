// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 传输错误的判别：一次发送失败是「连接根本没建立，对方一个字节都没收到」，还是「可能已经送到了」。
// 只看 HTTP 状态和传输错误码（错误码由同目录 telegram-error-diagnostics.js 抽取），不含任何渠道协议；
// 渠道的发送策略和心跳的送达回执都靠它决定能不能补发。原来写在 Telegram 渠道的 telegram-delivery-policy.js 里，
// 心跳发布为此依赖渠道。正文原样搬来，telegram-delivery-policy.js 照旧导出 isConnectPhaseFailure。

const { telegramErrorDiagnostics } = require('./telegram-error-diagnostics');

// 这些错误码出现时连接根本没建立（被拒、没路由、DNS 不通、建连超时），
// Telegram 一个字节都没收到，不是「可能已经送到了」。原来一律当投递未知，群回复被扣下
// 永不补发——实测一周内被扣下的 94 条里，83 条是 fetch failed，CONNECT_TIMEOUT 出现 77 次。
// ECONNRESET / EPIPE 不在这里：请求可能已经发出去一半，仍按未知处理。
const CONNECT_PHASE_CODES = new Set([
  'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'EAI_AGAIN', 'ENOTFOUND', 'EADDRNOTAVAIL',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function hasTelegramHttpResponse(error) {
  const status = Number(error?.status);
  return Number.isFinite(status) && status >= 100;
}

function isConnectPhaseFailure(error) {
  if (!error || typeof error !== 'object' || hasTelegramHttpResponse(error)) return false;
  if (error.deliveryOutcome === 'unknown') return false;
  const { transportCodes } = telegramErrorDiagnostics(error);
  return transportCodes.length > 0 && transportCodes.every((code) => CONNECT_PHASE_CODES.has(code));
}

module.exports = { CONNECT_PHASE_CODES, hasTelegramHttpResponse, isConnectPhaseFailure };

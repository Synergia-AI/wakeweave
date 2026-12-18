// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { createHttpTransport } = require('../../core/transport/http-transport.js');
const DEFAULT_BACKGROUND_TIMEOUT_MS = 600000;

// 4.7 万 token 的折叠曾在 300837 ms 被默认响应头超时切断。将超时设为零后，
// 一条陈旧连接又使三档折叠各空耗 600 秒。保留有限的响应期限，只短暂复用空闲连接。
const transports = new Map();
function backgroundDispatcher(backgroundTimeoutHint) {
  const timeoutMs = Math.max(60000, Number(backgroundTimeoutHint) || DEFAULT_BACKGROUND_TIMEOUT_MS);
  if (!transports.has(timeoutMs)) {
    transports.set(timeoutMs, createHttpTransport({
      headersTimeout: timeoutMs, bodyTimeout: timeoutMs, keepAliveTimeout: 10000, connectTimeout: 15000,
    }));
  }
  return transports.get(timeoutMs);
}
backgroundDispatcher();

function backgroundFetchInit(init, backgroundTimeoutHint) {
  return { ...init, dispatcher: backgroundDispatcher(backgroundTimeoutHint) };
}

module.exports = { DEFAULT_BACKGROUND_TIMEOUT_MS, backgroundDispatcher, backgroundFetchInit };

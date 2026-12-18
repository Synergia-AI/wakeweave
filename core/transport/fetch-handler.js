// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// fetch 的公开 dispatcher 接口有两代回调。按实际能力接线，不读取全局池或私有字段。
function fetchHandler(handler, controller) {
  const has = names => names.every(name => typeof handler[name] === 'function');
  const raw = fields => fields.map(field => Buffer.from(field, 'latin1'));
  if (has(['onRequestStart', 'onResponseStart', 'onResponseData', 'onResponseEnd', 'onResponseError'])) {
    return {
      start: () => handler.onRequestStart(controller, null),
      headers(response) {
        controller.rawHeaders = raw(response.rawHeaders);
        handler.onResponseStart(controller, response.statusCode, response.headers, response.statusMessage);
      },
      data: chunk => handler.onResponseData(controller, chunk),
      end: response => handler.onResponseEnd(controller, response.trailers),
      error: error => handler.onResponseError(controller, error),
    };
  }
  if (has(['onConnect', 'onHeaders', 'onData', 'onComplete', 'onError'])) {
    return {
      start: () => handler.onConnect(controller.abort, null),
      headers(response) {
        if (handler.onHeaders(response.statusCode, raw(response.rawHeaders), controller.resume, response.statusMessage) === false) controller.pause();
      },
      data(chunk) { if (handler.onData(chunk) === false) controller.pause(); },
      end: response => handler.onComplete(raw(response.rawTrailers)),
      error: error => handler.onError(error),
    };
  }
  throw new TypeError('HTTP 传输无法安装：fetch 派发回调不兼容');
}

// 未验证过的 fetch 实现升级后在装载时告警一次；派发仍按回调能力判断。
// 两代公开契约分别随 7.x、8.x 发布，不依赖内部池的存在或创建时机。
if (!/^(7|8)\./.test(process.versions.undici || '') || typeof globalThis.fetch !== 'function') {
  process.emitWarning('HTTP 连接策略：当前内置 fetch 的派发契约尚未验证，请运行双版本传输闸');
}

module.exports = { fetchHandler };

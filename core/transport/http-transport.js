// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const http = require('node:http');
const https = require('node:https');
const { Readable, pipeline } = require('node:stream');
const { wireHeaders, requestBody } = require('./request-framing.js');
const { fetchHandler } = require('./fetch-handler.js');

// 保留调用方按 cause.code / name 区分建连失败、响应头超时和响应体停顿的契约。
function deadlineError(stage) {
  const name = { Connect: 'ConnectTimeoutError', Headers: 'HeadersTimeoutError', Body: 'BodyTimeoutError' }[stage];
  return Object.assign(new Error(`${stage} Timeout Error`), { name, code: `UND_ERR_${stage.toUpperCase()}_TIMEOUT` });
}

function dispatchRequest(options, handler, policy, agents, inspectResponse) {
  const origin = new URL(options.origin);
  const secure = origin.protocol === 'https:';
  const client = secure ? https : http;
  let connected = false;
  let response;
  let timer;
  let finished = false;
  let req;
  function arm(ms, stage) {
    clearTimeout(timer);
    timer = setTimeout(() => req.destroy(deadlineError(stage)), ms);
    timer.unref();
  }
  const controller = {
    pause() { clearTimeout(timer); response.pause(); },
    resume() {
      if (!finished && response) {
        arm(policy.bodyTimeout, 'Body');
        response.resume();
      }
    },
    abort(reason) { req.destroy(reason); },
  };
  const events = fetchHandler(handler, controller);
  const headers = wireHeaders(origin, options, policy.keepAliveTimeout > 0);
  const body = requestBody(options.body, headers);
  req = client.request(origin, {
    path: options.path, method: options.method,
    headers,
    agent: secure ? agents.https : agents.http,
  });
  function fail(error) {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    events.error(error);
  }
  req.on('error', fail);
  arm(policy.connectTimeout, 'Connect');
  req.once('socket', socket => {
    // Agent 的 timeout 只约束空闲复用；活动请求由三个独立的期限管理。
    socket.setTimeout(0);
    function ready() {
      connected = true;
      clearTimeout(timer);
      if (req.writableFinished && !finished && !response) arm(policy.headersTimeout, 'Headers');
    }
    if (req.reusedSocket || (!secure && !socket.connecting)) ready();
    else socket.once(secure ? 'secureConnect' : 'connect', ready);
  });
  req.once('finish', () => {
    if (connected && !finished && !response) arm(policy.headersTimeout, 'Headers');
  });
  req.once('upgrade', (_res, socket) => {
    socket.destroy();
    fail(new Error('HTTP 传输不支持协议升级'));
  });
  req.once('response', incoming => {
    response = incoming;
    arm(policy.bodyTimeout, 'Body');
    response.on('error', fail);
    try { inspectResponse?.(origin, response, options.path); } catch (error) {
      fail(error);
      req.destroy();
      return;
    }
    response.once('end', () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      events.end(response);
    });
    events.headers(response);
    response.on('data', chunk => {
      timer.refresh();
      events.data(chunk);
    });
  });
  events.start();
  if (body == null) req.end();
  else pipeline(Readable.from(body), req, error => { if (error) fail(error); });
  return true;
}

function createHttpTransport(settings, { lookup } = {}) {
  const policy = Object.freeze({ ...settings });
  for (const key of ['headersTimeout', 'bodyTimeout', 'connectTimeout', 'keepAliveTimeout']) {
    const min = key === 'keepAliveTimeout' ? 0 : 1;
    if (!Number.isSafeInteger(policy[key]) || policy[key] < min || policy[key] > 2147483647) {
      throw new TypeError(`HTTP 连接策略无效：${key}`);
    }
  }
  // 不复用的 Agent 也独立于默认池。后台空闲期限还受服务端更短的 Keep-Alive 提示约束。
  if (typeof http.request !== 'function' || typeof https.request !== 'function') {
    throw new TypeError('HTTP 传输无法安装：运行时缺少标准库请求接口');
  }
  const agentOptions = { keepAlive: policy.keepAliveTimeout > 0, timeout: policy.keepAliveTimeout, lookup };
  const agents = { http: new http.Agent(agentOptions), https: new https.Agent(agentOptions) };
  return Object.freeze({
    policy,
    dispatch: (options, handler, inspectResponse) => dispatchRequest(options, handler, policy, agents, inspectResponse),
    close() { agents.http.destroy(); agents.https.destroy(); },
  });
}

module.exports = { createHttpTransport };

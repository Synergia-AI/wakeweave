// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
const { environmentKey } = require('../../../core/config/deployment-environment.cjs');
const { runtimeName } = require('../../../core/contracts/runtime-identity.cjs');

/*
 * agy-tool-bridge.js —— 引擎这一侧的工具通道
 *
 * agy 使用隔离账号，不能读取引擎目录和密钥。它按 session/new 里的 mcpServers 配置拉起
 * agy-tools-mcp-shim.cjs（一个零依赖的 stdio MCP 服务器），shim 再经本机回环 TCP 连到这里。
 * 这里只做「通道」：监听、认证、分帧、超时、连接数上限；真正判断「这一轮能不能用」和执行工具的是
 * 执行器（agy-main-executor.js）注入的 handler。
 *
 * 协议：逐行 JSON。shim 每发一行 {v:1, token, id, method, params}，这里回一行 {v:1, id, result} 或 {v:1, id, error:{message}}。
 *   method 只有 tools/list 和 tools/call。每一行都要带对令牌；令牌不对（或第一行迟迟不来、行太长、不是 JSON）立刻断开，不回任何字。
 * 令牌：随机 32 字节，只在内存里；执行器每开一扇新窗换一个（rotateToken），经 mcpServers[].env 交给 shim。
 * 等待都有上限：第一行 firstLineTimeoutMs；每次调用 callTimeoutMs（到点回一个「超时、结果不明」的错，不等工具）；
 * 关闭时把所有连接直接断掉，不等在途的工具。
 * 只监听本机回环。日志不写工具参数和结果正文，只记名字和长度。
 */

const { requireDeploySection } = require('../../../core/contracts/deploy-profile.js');
const net = require('node:net');
const crypto = require('node:crypto');

const DEFAULTS = Object.freeze({
  host: requireDeploySection('endpoints').agyToolDefaultHost,
  port: 0,
  maxConnections: 4,
  callTimeoutMs: 120 * 1000,
  firstLineTimeoutMs: 5 * 1000,
  idleTimeoutMs: 10 * 60 * 1000,
  maxLineBytes: 4 * 1024 * 1024,
  maxInFlightPerSocket: 4,
});

const ENV = Object.freeze({
  host: environmentKey('AGENT_TOOLS_HOST'),
  port: environmentKey('AGENT_TOOLS_PORT'),
  token: environmentKey('AGENT_TOOLS_TOKEN'),
  serverName: environmentKey('AGENT_TOOLS_SERVER_NAME'),
  callTimeoutMs: environmentKey('AGENT_TOOLS_CALL_TIMEOUT_MS'),
  ownerDisplay: environmentKey('AGENT_TOOLS_OWNER_DISPLAY'),
});

function tokensEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

class AgyToolBridge {
  /**
   * @param {object} o
   * @param {(req:{method:string, params:object}) => Promise<object>} o.handler  执行器给的处理函数，返回 result 对象
   */
  constructor({
    handler,
    host = DEFAULTS.host,
    port = DEFAULTS.port,
    maxConnections = DEFAULTS.maxConnections,
    callTimeoutMs = DEFAULTS.callTimeoutMs,
    firstLineTimeoutMs = DEFAULTS.firstLineTimeoutMs,
    idleTimeoutMs = DEFAULTS.idleTimeoutMs,
    maxLineBytes = DEFAULTS.maxLineBytes,
    maxInFlightPerSocket = DEFAULTS.maxInFlightPerSocket,
    serverName = runtimeName('agentKey'),
    log = null,
  } = {}) {
    if (typeof handler !== 'function') throw new TypeError('AgyToolBridge 需要 handler');
    // 只许本机回环：配置里写了别的地址也改回本机回环
    this.host = host === '127.0.0.1' || host === '::1' ? host : '127.0.0.1';
    this.port = Number.isInteger(Number(port)) && Number(port) >= 0 && Number(port) <= 65535 ? Number(port) : 0;
    this.maxConnections = Math.max(1, Math.trunc(Number(maxConnections) || DEFAULTS.maxConnections));
    this.callTimeoutMs = Math.max(100, Number(callTimeoutMs) || DEFAULTS.callTimeoutMs);
    this.firstLineTimeoutMs = Math.max(50, Number(firstLineTimeoutMs) || DEFAULTS.firstLineTimeoutMs);
    this.idleTimeoutMs = Math.max(1000, Number(idleTimeoutMs) || DEFAULTS.idleTimeoutMs);
    this.maxLineBytes = Math.max(1024, Number(maxLineBytes) || DEFAULTS.maxLineBytes);
    this.maxInFlightPerSocket = Math.max(1, Math.trunc(Number(maxInFlightPerSocket) || DEFAULTS.maxInFlightPerSocket));
    this.serverName = serverName;
    this.handler = handler;
    this.log = (message) => { try { (log || (() => {}))(`[agy-tools] ${message}`); } catch (_) { /* ignore */ } };
    this.server = null;
    this.startPromise = null;
    this._closing = false;
    this.sockets = new Set();
    this.boundPort = null;
    this._token = crypto.randomBytes(32).toString('hex');
    this._previousToken = null;
    this.stats = { connections: 0, authFailures: 0, calls: 0, timeouts: 0, rejectedFull: 0 };
  }

  get token() { return this._token; }

  /** 换一个新令牌（每开一扇新窗调一次）。grace=true 时旧令牌宽限至 commit/rollback。 */
  rotateToken({ grace = false } = {}) {
    this._previousToken = grace ? this._token : null;
    this._token = crypto.randomBytes(32).toString('hex');
    return this._token;
  }

  commitTokenRotation() {
    this._previousToken = null;
  }

  rollbackTokenRotation() {
    if (!this._previousToken) return;
    this._token = this._previousToken;
    this._previousToken = null;
  }

  _tokenValid(token) {
    return tokensEqual(token, this._token) || (this._previousToken !== null && tokensEqual(token, this._previousToken));
  }

  isListening() {
    return Boolean(this.server && this.server.listening && this.boundPort);
  }

  /** 起监听；已经起了就直接返回端口。 */
  async start() {
    this._closing = false;
    if (this.isListening()) return { host: this.host, port: this.boundPort };
    if (this.startPromise) return this.startPromise;
    this.startPromise = new Promise((resolve, reject) => {
      const server = net.createServer({ pauseOnConnect: false }, (socket) => this._onConnection(socket));
      server.maxConnections = this.maxConnections; // 超过的连接 node 直接断开
      server.on('drop', () => { this.stats.rejectedFull += 1; this.log('连接数到上限，新连接被丢弃'); });
      const onError = (error) => {
        server.removeListener('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        if (this._closing) {
          try { server.close(); } catch (_) {}
          reject(new Error('工具通道在启动期间已关闭'));
          return;
        }
        server.on('error', (error) => this.log(`监听出错：${diagnosticError(error)}`));
        server.unref(); // 不因为这个监听把引擎进程吊着不退
        this.server = server;
        this.boundPort = server.address().port;
        this.log(`监听 ${this.host}:${this.boundPort}（最多 ${this.maxConnections} 条连接）`);
        resolve({ host: this.host, port: this.boundPort });
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen({ host: this.host, port: this.port, exclusive: true });
    });
    try {
      return await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  /** 交给 shim 的环境变量（ACP mcpServers[].env 的形状）。必须先 start()。 */
  envFor() {
    if (!this.isListening()) throw new Error('工具通道还没起监听');
    return [
      { name: ENV.host, value: this.host },
      { name: ENV.port, value: String(this.boundPort) },
      { name: ENV.token, value: this._token },
      { name: ENV.serverName, value: String(this.serverName) },
      { name: ENV.callTimeoutMs, value: String(this.callTimeoutMs) },
      { name: ENV.ownerDisplay, value: String(runtimeName('ownerDisplay')) },
    ];
  }

  /** 关监听、断开所有连接。在途的工具不等（它们自己的结果由执行器按「结果不明」记账）。绝不抛。 */
  async close() {
    this._closing = true;
    const pendingStart = this.startPromise;
    if (pendingStart) { try { await pendingStart; } catch (_) {} }
    const server = this.server;
    this.server = null;
    this.boundPort = null;
    for (const socket of this.sockets) { try { socket.destroy(); } catch (_) { /* ignore */ } }
    this.sockets.clear();
    if (!server) return;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1000);
      timer.unref?.();
      try { server.close(() => { clearTimeout(timer); resolve(); }); } catch (_) { clearTimeout(timer); resolve(); }
    });
    this.log('监听已关');
  }

  _onConnection(socket) {
    this.stats.connections += 1;
    this.sockets.add(socket);
    socket.setNoDelay(true);
    socket.on('error', () => {});
    socket.on('close', () => this.sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    let authed = false;
    let closed = false;
    let inFlight = 0;
    const kill = (why) => {
      if (closed) return;
      closed = true;
      if (why) this.log(`断开一条连接：${why}`);
      try { socket.destroy(); } catch (_) { /* ignore */ }
    };
    const firstLineTimer = setTimeout(() => { if (!authed) kill('第一行没在时限内到'); }, this.firstLineTimeoutMs);
    firstLineTimer.unref?.();
    socket.setTimeout(this.idleTimeoutMs, () => kill('空闲太久'));
    socket.on('close', () => clearTimeout(firstLineTimer));
    socket.on('data', (chunk) => {
      if (closed) return;
      // 逐段检查 chunk 内任意单行或剩余尾段是否超过 maxLineBytes，防止 "a\n"+50MB 绕过前置保护。
      let scanFrom = 0;
      let prefixLen = buffer.length;
      while (scanFrom <= chunk.length) {
        const nl = chunk.indexOf(0x0a, scanFrom);
        const segLen = (nl < 0 ? chunk.length - scanFrom : nl - scanFrom) + prefixLen;
        if (segLen > this.maxLineBytes) { kill('一行太长'); return; }
        if (nl < 0) break;
        prefixLen = 0;
        scanFrom = nl + 1;
      }
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      let index;
      while ((index = buffer.indexOf(0x0a)) >= 0) {
        if (index > this.maxLineBytes) { kill('一行太长'); return; }
        const line = buffer.subarray(0, index).toString('utf8').trim();
        buffer = buffer.subarray(index + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch (_) { kill('不是 JSON'); return; }
        if (!message || typeof message !== 'object' || !this._tokenValid(message.token)) {
          this.stats.authFailures += 1;
          kill('令牌不对');
          return;
        }
        if (!authed) { authed = true; clearTimeout(firstLineTimer); }
        if (inFlight >= this.maxInFlightPerSocket) {
          if (!socket.destroyed) {
            try { socket.write(`${JSON.stringify({ v: 1, id: message.id ?? null, error: { message: '工具通道单连接并发已达上限' } })}\n`); } catch (_) {}
          }
          continue;
        }
        inFlight += 1;
        void this._serve(socket, message).finally(() => { inFlight = Math.max(0, inFlight - 1); });
      }
      if (buffer.length > this.maxLineBytes) kill('一行太长');
    });
  }

  async _serve(socket, message) {
    const id = message.id ?? null;
    const method = String(message.method || '');
    const reply = (payload) => {
      if (socket.destroyed) return;
      try { socket.write(`${JSON.stringify({ v: 1, id, ...payload })}\n`); } catch (_) { /* 对面走了 */ }
    };
    if (method !== 'tools/list' && method !== 'tools/call') {
      reply({ error: { message: `不认识的方法 ${method}` } });
      return;
    }
    this.stats.calls += 1;
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ __timeout: true }), this.callTimeoutMs);
      timer.unref?.();
    });
    try {
      const outcome = await Promise.race([
        Promise.resolve().then(() => this.handler({ method, params: message.params && typeof message.params === 'object' ? message.params : {} })),
        timeout,
      ]);
      if (outcome && outcome.__timeout) {
        this.stats.timeouts += 1;
        const name = method === 'tools/call' ? String(message.params?.name || '?') : method;
        this.log(`${name} ${this.callTimeoutMs}ms 没回，先回超时（执行结果不明）`);
        reply(method === 'tools/call'
          ? { result: {
            content: [{ type: 'text', text: `桥执行这个工具超过 ${Math.round(this.callTimeoutMs / 1000)} 秒还没有结果，执行结果不明：它可能已经做了，也可能没做。不要再调用一次，照实告诉 ${runtimeName('ownerDisplay')} 结果不确定。` }],
            isError: true,
          } }
          : { error: { message: '引擎没在时限内回工具清单' } });
        return;
      }
      reply({ result: outcome });
    } catch (error) {
      reply({ error: { message: diagnosticError(error) } });
    } finally {
      clearTimeout(timer);
    }
  }
}

module.exports = { AgyToolBridge, ENV, DEFAULTS, tokensEqual };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// agy acp（Google Antigravity CLI 自带的 ACP 服务）客户端。
// 引擎在 ask 里把用户的私聊轮交给部署环境本机一个常驻的 `agy acp`
// 出第一稿，这个模块只管和那个子进程说话：起进程、initialize、建/续会话、送一轮、收流、答权限请求、
// cancel、读用量、停进程。上下文怎么拼、什么时候换窗、出错后退回 API，都是调用方的事。
//
// 协议：stdio 上逐行 JSON 的 JSON-RPC 2.0。报文形状以真实 agy 1.5.10 抓取的
// 协议样例为准。注意 agent→client 请求的 id 是字符串（样例里是 "1"）。
// 切模型： 在 agy 1.5.10 上验证 session/set_model 可用；resume 后模型回默认，需重切
// （所以 resumeSession 也收 modelId）。set_config_option 那条退路保留，真机没走到过。
//
// 传输：transport={type:'spawn'}（默认，自己起子进程）或 {type:'unix', path, connectTimeoutMs?}。
// 生产上引擎是 User=角色 + NoNewPrivileges，不能自己起另一个用户的 agy，所以走 systemd socket 激活（Accept=yes）：
// 每条连接 systemd 起一个 agy acp，它的 stdin/stdout 就是这条连接，stderr 进 journal。
// unix 模式下：没有 pid、没有 stderr（hint 只能来自 RPC 错误）；连接关了/出错 = 进程退出；
// stop() = 半关闭写端等对端关，超时 destroy。错误 code 见 UNAVAILABLE_CODES。
//
// 硬约束（这东西要常驻在生产引擎进程里）：
// - 任何情况下不让异常或未处理的 rejection 冒到调用方进程：子进程 stdin/stdout/stderr、readline 的 error 都接住，
// 退出回调抛错或拒绝时只记日志，避免回调异常打断清理。
// - 不留孤儿进程：子进程自成进程组（detached），停机超时或管道断了就从叶子往根杀整棵树，退出后再补一刀进程组。
// - 进程一退，所有在途请求立刻以 AgyUnavailableError 失败，不让任何 Promise 永远挂着。
// - 「从没起来过」和「起来之后断了」可区分：start() 里抛出的错误一律 phase:'start'；
//   起来之后进程没了是 AgyUnavailableError，code:'AGY_EXITED'，phase:'running'。
// - 日志不写 prompt 正文（只记长度），邮箱打码。

const { spawn: defaultSpawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { AgyError, AgyUnavailableError, AgyAuthError, AgyQuotaError, AgyBusyError, AgyTimeoutError, AgyProtocolError,
  ERROR_RULES, UNAVAILABLE_CODES, classifyAgyError, maskEmails } = require('./agy-acp-errors.js');
const { planConfigModelSwitch, pickPermissionOutcome } = require('./agy-acp-wire-types.js');
const { AgyAcpClientTransport } = require('./agy-acp-client-transport.js');
const { AgyAcpRpc } = require('./agy-acp-rpc.js');
const { AgyAcpSessions } = require('./agy-acp-sessions.js');
const { AgyAcpTurns } = require('./agy-acp-turns.js');

class AgyAcpClient extends EventEmitter {
  #connection;
  #rpc;
  #sessions;
  #turns;

  constructor({
    agyBin,
    agyArgs = ['acp'],
    cwd = process.cwd(),
    env = process.env,
    spawn = defaultSpawn,
    log = console.log,
    startTimeoutMs = 60_000,
    requestTimeoutMs = 60_000,
    turnTimeoutMs = 10 * 60_000,
    cancelGraceMs = 15_000,
    permissionTimeoutMs = 30_000,
    stopTimeoutMs = 5_000,
    killWaitMs = 3_000,
    exitDrainMs = 250,
    stderrTailChars = 8192,
    logStderr = false,
    detached = true,
    onPermission = null,
    transport = { type: 'spawn' },
  } = {}) {
    super();
    const t = transport && typeof transport === 'object' ? transport : { type: 'spawn' };
    this.log = typeof log === 'function' ? log : () => {};
    this.onPermission = onPermission;
    const writeLog = line => this._log(line);
    this.#connection = new AgyAcpClientTransport({
      agyBin, agyArgs, cwd, env, spawn, transport, startTimeoutMs, stopTimeoutMs, killWaitMs,
      exitDrainMs, stderrTailChars, logStderr, detached,
    }, {
      request: (...args) => this.#rpc.request(...args),
      receive: line => this.#rpc.receive(line),
      rejectPending: makeError => this.#rpc.rejectAll(makeError),
      resetSessions: () => this.#sessions.detachAll(),
      abortTurns: makeError => this.#turns.abortAll(makeError),
      onExit: info => this.emit('exit', info),
      log: writeLog,
    });
    this.#rpc = new AgyAcpRpc({
      requestTimeoutMs, write: message => this.#connection.write(message), phase: () => this.#connection.phase,
      stderrMark: () => this.#connection.stderrMark, stderrSince: mark => this.#connection.stderrSince(mark),
      onAgentRequest: message => this.#turns.routeAgentRequest(message),
      onUpdate: (sessionId, update) => this._onSessionUpdate(sessionId, update),
      log: writeLog,
    });
    this.#sessions = new AgyAcpSessions({
      cwd, request: (...args) => this.#rpc.request(...args), assertReady: () => this._assertReady(),
      activeTurn: id => this.#turns.get(id), log: writeLog,
    });
    this.#turns = new AgyAcpTurns({
      turnTimeoutMs, cancelGraceMs, permissionTimeoutMs, permissionHandler: () => this.onPermission,
      rpc: this.#rpc, writable: () => this.#connection.writable(), assertReady: () => this._assertReady(),
      session: id => this.#sessions.get(id), log: writeLog,
    });
  }

  get pid() { return this.#connection.pid; }
  get state() { return this.#connection.state; }
  get agentInfo() { return this.#connection.agentInfo; }
  get capabilities() { return this.#connection.capabilities; }
  get transport() { return this.#connection.transport; }
  get _sock() { return this.#connection._sock; }

  start() { return this.#connection.start(); }
  stop() { return this.#connection.stop(); }
  isAlive() { return this.#connection.isAlive(); }
  newSession(options) { return this.#sessions.newSession(options); }
  resumeSession(id, options) { return this.#sessions.resumeSession(id, options); }
  forgetSession(id) { return this.#sessions.forget(id); }
  setModel(id, model) { return this.#sessions.setModel(id, model); }
  currentModelId(id) { return this.#sessions.currentModelId(id); }
  availableModelIds(id) { return this.#sessions.availableModelIds(id); }
  lastUsage(id) { return this.#sessions.lastUsage(id); }
  prompt(id, input, options) { return this.#turns.prompt(id, input, options); }
  cancel(id) { return this.#turns.cancel(id); }

  _onSessionUpdate(id, update) { return this.#sessions.update(id, update); }

  _log(message) {
    try { this.log(maskEmails(`[agy-acp] ${message}`)); } catch (_) {}
  }

  _assertReady() {
    if (!this.isAlive()) {
      throw new AgyUnavailableError(`agy 不在就绪状态（${this.state}）`, {
        code: 'AGY_NOT_READY', phase: 'running', raw: this.#connection.exitInfo ? { ...this.#connection.exitInfo } : null,
      });
    }
  }

}

module.exports = {
  AgyAcpClient,
  AgyError,
  AgyUnavailableError,
  AgyAuthError,
  AgyQuotaError,
  AgyBusyError,
  AgyTimeoutError,
  AgyProtocolError,
  ERROR_RULES,
  UNAVAILABLE_CODES,
  classifyAgyError,
  maskEmails,
  planConfigModelSwitch,
  pickPermissionOutcome,
};

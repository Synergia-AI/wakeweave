// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const { spawnSync } = require('node:child_process');
const net = require('node:net');
const readline = require('node:readline');
const { AgyError, AgyUnavailableError, AgyProtocolError, UNAVAILABLE_CODES, classifyAgyError, maskEmails, maskDeep } = require('./agy-acp-errors.js');

class AgyAcpClientTransport {
  constructor({
    agyBin, agyArgs, cwd, env, spawn, transport, startTimeoutMs, stopTimeoutMs, killWaitMs,
    exitDrainMs, stderrTailChars, logStderr, detached,
  }, { request, receive, rejectPending, resetSessions, abortTurns, onExit, log }) {
    const t = transport && typeof transport === 'object' ? transport : { type: 'spawn' };
    if (t.type !== 'spawn' && t.type !== 'unix') throw new TypeError(`AgyAcpClient 不认识的 transport.type：${t.type}`);
    if (t.type === 'unix' && (!t.path || typeof t.path !== 'string')) throw new TypeError('unix transport 需要 path');
    if (t.type === 'spawn' && !agyBin) throw new TypeError('AgyAcpClient 需要 agyBin');
    // createConnection 是 unix 测试注入，生产由 systemd socket 激活。
    this.transport = t.type === 'unix'
      ? {
        type: 'unix', path: t.path, connectTimeoutMs: t.connectTimeoutMs ?? 10_000,
        createConnection: typeof t.createConnection === 'function' ? t.createConnection : null,
      }
      : { type: 'spawn' };
    this.agyBin = agyBin;
    this.agyArgs = Array.isArray(agyArgs) ? agyArgs.slice() : ['acp'];
    this.cwd = cwd;
    this.env = env;
    this.spawnImpl = spawn;
    this.startTimeoutMs = startTimeoutMs;
    this.stopTimeoutMs = stopTimeoutMs;
    this.killWaitMs = killWaitMs;
    this.exitDrainMs = exitDrainMs;
    this.stderrTailChars = stderrTailChars;
    this.logStderr = logStderr;
    this.detached = detached;
    this.request = request;
    this.receive = receive;
    this.rejectPending = rejectPending;
    this.resetSessions = resetSessions;
    this.abortTurns = abortTurns;
    this.onExit = onExit;
    this._log = log;
    this.agentInfo = null;
    this.capabilities = null;
    this._child = null;          // spawn 模式的子进程
    this._sock = null;           // unix 模式的连接
    this._conn = null;           // 当前这一条（child 或 sock），所有「是不是旧连接的迟到事件」都拿它比
    this._state = 'idle'; // idle | starting | ready | stopping | exited
    this._everReady = false;
    this._stopRequested = false;
    this._stdinBroken = false;
    this._startPromise = null;
    this._exitPromise = Promise.resolve(null);
    this._exitInfo = null;
    this._stderrTail = '';
    this._stderrTotal = 0;
  }

  get phase() { return this._everReady ? 'running' : 'start'; }
  get stderrMark() { return this._stderrTotal; }
  get exitInfo() { return this._exitInfo; }

  // unix 模式没有 pid（进程归 systemd 管）
  get pid() {
    if (this.transport.type !== 'spawn') return null;
    return this._child && this._child.pid ? this._child.pid : null;
  }

  get state() {
    return this._state;
  }

  _connAlive() {
    if (this.transport.type === 'unix') {
      const sock = this._sock;
      return Boolean(sock && this._conn === sock && !sock.destroyed && this._state !== 'exited');
    }
    const child = this._child;
    return Boolean(child && this._conn === child && child.exitCode === null && child.signalCode === null);
  }

  _out() {
    if (this.transport.type === 'unix') return this._sock;
    return this._child ? this._child.stdin : null;
  }

  isAlive() {
    return Boolean(this._state === 'ready' && this._connAlive() && !this._stdinBroken);
  }

  // ---------- 生命周期 ----------

  start() {
    if (this._startPromise) return this._startPromise;
    if (this._state === 'ready') {
      return Promise.resolve({ agentInfo: this.agentInfo, capabilities: this.capabilities });
    }
    if (this._state === 'stopping') {
      return Promise.reject(new AgyUnavailableError('agy 正在停机，不能 start', { code: 'AGY_STOPPING', phase: 'start' }));
    }
    const promise = this._doStart();
    this._startPromise = promise;
    const clear = () => { if (this._startPromise === promise) this._startPromise = null; };
    promise.then(clear, clear);
    return promise;
  }

  async _doStart() {
    this._everReady = false;
    this._stopRequested = false;
    this._stdinBroken = false;
    this._stderrTail = '';
    this._stderrTotal = 0;
    this._exitInfo = null;
    this.resetSessions();

    let conn;
    if (this.transport.type === 'unix') {
      conn = await this._connectUnix(); // 连不上直接抛 AgyUnavailableError（phase:start）
    } else {
      conn = this._spawnChild();
    }

    try {
      const result = await this.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }, { timeoutMs: this.startTimeoutMs, phase: 'start' });
      const caps = (result && result.agentCapabilities) || {};
      const sessionCaps = caps.sessionCapabilities || caps.session_capabilities || {};
      const missing = [];
      if (!sessionCaps.resume) missing.push('sessionCapabilities.resume');
      if (!(caps._meta && caps._meta.antigravity && caps._meta.antigravity.systemPrompt && caps._meta.antigravity.systemPrompt.append)) {
        missing.push('_meta.antigravity.systemPrompt.append');
      }
      if (missing.length) {
        throw new AgyProtocolError(`agy 没声明需要的能力：${missing.join('、')}`, {
          code: 'AGY_MISSING_CAPABILITY', phase: 'start', raw: { result: maskDeep(result) },
        });
      }
      if (result.protocolVersion !== 1) this._log(`注意：对方 protocolVersion=${result.protocolVersion}`);
      if (this._state !== 'starting' || this._conn !== conn) {
        throw new AgyUnavailableError('agy 在 initialize 之后就没了', {
          code: UNAVAILABLE_CODES[this.transport.type].startFailed, phase: 'start',
        });
      }
      this.agentInfo = result.agentInfo || null;
      this.capabilities = caps;
      this._state = 'ready';
      this._everReady = true;
      this._log(`就绪 ${this.agentInfo ? `${this.agentInfo.name} ${this.agentInfo.version}` : ''}`);
      return { agentInfo: this.agentInfo, capabilities: this.capabilities };
    } catch (error) {
      await this._killAndWait(conn, 'start 失败');
      const err = error instanceof AgyError
        ? error
        : new AgyUnavailableError(`agy 起不来：${error && error.message}`, {
          code: UNAVAILABLE_CODES[this.transport.type].startFailed, cause: error,
        });
      err.phase = 'start';
      throw err;
    }
  }

  // unix：连上（或失败）之后才返回。连接被拒、路径不存在、超时都是「起不来」。
  _connectUnix() {
    const { path: sockPath, connectTimeoutMs, createConnection } = this.transport;
    let sock;
    try {
      sock = (createConnection || net.createConnection)({ path: sockPath });
    } catch (error) {
      this._state = 'exited';
      return Promise.reject(new AgyUnavailableError(`连不上 agy socket：${diagnosticError(error)}`, {
        code: UNAVAILABLE_CODES.unix.spawnFailed, phase: 'start', cause: error, raw: { error: error.message, path: sockPath },
      }));
    }
    this._sock = sock;
    this._child = null;
    this._conn = sock;
    this._state = 'starting';
    return new Promise((resolve, reject) => {
      let timer = null;
      const onConnected = () => {
        clearTimeout(timer);
        this._log(`连上 agy socket ${sockPath}`);
        resolve(sock);
      };
      const onFailed = (error) => {
        clearTimeout(timer);
        reject(error);
      };
      this._wireSocket(sock, { onConnected, onFailed });
      timer = setTimeout(() => {
        const error = new Error(`connect ${connectTimeoutMs}ms 超时`);
        error.code = 'ETIMEDOUT';
        try { sock.destroy(error); } catch (_) {}
      }, connectTimeoutMs);
    });
  }

  _wireSocket(sock, { onConnected, onFailed }) {
    let resolveExit;
    this._exitPromise = new Promise((resolve) => { resolveExit = resolve; });
    let finalized = false;
    let connected = false;
    let lastError = null;
    const finalize = (info) => {
      if (finalized) return;
      finalized = true;
      try { this._finalize(sock, info); } catch (error) { this._log(`收尾出错：${diagnosticError(error)}`); }
      if (!connected) {
        const err = lastError || new Error('连接在连上之前就关了');
        onFailed(new AgyUnavailableError(`连不上 agy socket（${this.transport.path}）：${err.code || ''} ${diagnosticError(err)}`, {
          code: UNAVAILABLE_CODES.unix.spawnFailed, phase: 'start', cause: err,
          raw: { error: err.code || err.message, path: this.transport.path },
        }));
      }
      resolveExit(this._exitInfo);
    };
    sock.on('connect', () => {
      connected = true;
      onConnected();
    });
    sock.on('error', (error) => {
      lastError = error;
      this._stdinBroken = true;
      this._log(`socket 出错：${diagnosticError(error)}`);
    });
    // 'close' 一定在 'end'（读完最后几行）和 'error' 之后
    sock.on('close', (hadError) => finalize({
      exitCode: null, signal: null,
      connectError: connected ? null : (lastError || new Error('closed before connect')),
      socketError: hadError ? lastError : null,
    }));
    const rl = readline.createInterface({ input: sock, crlfDelay: Infinity });
    rl.on('error', (error) => this._log(`socket 读行出错：${diagnosticError(error)}`));
    rl.on('line', (line) => {
      if (this._conn !== sock) return;
      this.receive(line);
    });
  }

  _spawnChild() {
    let child;
    try {
      child = this.spawnImpl(this.agyBin, this.agyArgs, {
        cwd: this.cwd,
        env: this.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: this.detached,
      });
    } catch (error) {
      this._state = 'exited';
      throw new AgyUnavailableError(`agy 起不来：${diagnosticError(error)}`, {
        code: 'AGY_SPAWN_FAILED', phase: 'start', cause: error, raw: { error: error.message },
      });
    }
    this._child = child;
    this._sock = null;
    this._conn = child;
    this._state = 'starting';
    this._wireChild(child);
    this._log(`起进程 pid=${child.pid || '?'} ${this.agyBin} ${this.agyArgs.join(' ')}`);
    return child;
  }

  _wireChild(child) {
    let resolveExit;
    this._exitPromise = new Promise((resolve) => { resolveExit = resolve; });
    let finalized = false;
    let drainTimer = null;
    let spawned = Boolean(child.pid);
    const finalize = (info) => {
      if (finalized) return;
      finalized = true;
      if (drainTimer) clearTimeout(drainTimer);
      try { this._finalize(child, info); } catch (error) { this._log(`收尾出错：${diagnosticError(error)}`); }
      resolveExit(this._exitInfo);
    };

    child.on('spawn', () => { spawned = true; });
    child.on('error', (error) => {
      this._log(`子进程 error：${diagnosticError(error)}`);
      if (!spawned && !child.pid) finalize({ spawnError: error, exitCode: null, signal: null });
    });
    child.on('exit', (exitCode, signal) => {
      // stdout 里可能还有没读完的行（比如最后一条回复），等 close 或者一小段时间再收尾
      drainTimer = setTimeout(() => finalize({ exitCode, signal }), this.exitDrainMs);
    });
    child.on('close', (exitCode, signal) => finalize({ exitCode, signal }));

    if (child.stdin) {
      child.stdin.on('error', (error) => {
        this._stdinBroken = true;
        this._log(`stdin 出错：${diagnosticError(error)}`);
      });
    }
    if (child.stderr) {
      child.stderr.on('error', (error) => this._log(`stderr 出错：${diagnosticError(error)}`));
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => this._onStderr(chunk));
    }
    if (child.stdout) {
      child.stdout.on('error', (error) => this._log(`stdout 出错：${diagnosticError(error)}`));
      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on('error', (error) => this._log(`stdout 读行出错：${diagnosticError(error)}`));
      rl.on('line', (line) => {
        if (this._conn !== child) return;
        this.receive(line);
      });
      rl.on('close', () => {
        // stdout 断了而进程还在：收不到任何回复了，等于不可用，杀掉让它走正常的退出收尾
        if (!finalized && child.exitCode === null && child.signalCode === null && !this._stopRequested) {
          this._log('stdout 断了但进程还在，杀进程树');
          this._killTree(child.pid);
        }
      });
    }
  }

  // conn 是 child（spawn）或 socket（unix）。unix 模式下「连接关了」就等于「进程退出」。
  _finalize(conn, info) {
    const { exitCode = null, signal = null, spawnError = null, connectError = null, socketError = null } = info || {};
    const isUnix = this.transport.type === 'unix';
    const codes = UNAVAILABLE_CODES[this.transport.type];
    const phase = this._everReady ? 'running' : 'start';
    const expected = this._stopRequested;
    const failedToStart = spawnError || connectError;
    let code;
    if (failedToStart) code = codes.spawnFailed;
    else if (expected) code = codes.stopped;
    else if (phase === 'start') code = codes.startFailed;
    else code = codes.exited;
    const stderr = this._stderrTail; // unix 模式没有 stderr（进 journal 了），永远是空串
    const hint = isUnix ? null : classifyAgyError({}, stderr);
    this._exitInfo = { exitCode, signal, expected, phase, code, hint, transport: this.transport.type };
    if (this._conn === conn) this._state = 'exited';

    // 进程组兜底：agy 退了但它拉起的 MCP 服务、worker 之类可能还在（只有 spawn 模式有进程可管）
    if (!isUnix && this.detached && conn.pid) {
      try { process.kill(-conn.pid, 'SIGKILL'); } catch (_) {}
    }

    const why = failedToStart
      ? `起不来：${diagnosticError(failedToStart)}`
      : isUnix ? `连接关闭${socketError ? `（${diagnosticError(socketError)}）` : ''}` : `退出 code=${exitCode} signal=${signal}`;
    if (!expected) {
      this._log(`agy ${why}（${phase === 'start' ? '启动阶段' : '运行中'}） stderr字符数=${stderr.length}`);
    } else {
      this._log(`agy 已停 ${why}`);
    }
    const makeError = (method) => new AgyUnavailableError(
      `agy ${failedToStart ? '起不来' : expected ? '已停机' : phase === 'start' ? '启动阶段就断了' : isUnix ? '连接断了' : '进程退出'}（${method}）：${why}`,
      {
        code, phase, hint, cause: failedToStart || socketError || undefined,
        raw: isUnix ? { socketError: socketError ? (socketError.code || socketError.message) : null } : { exitCode, signal, stderr },
      },
    );
    this.rejectPending(makeError);
    // 在途回合如果没有挂在 pending 上（理论上不会），也收掉
    this.abortTurns(makeError);
    this.resetSessions();

    try {
      this.onExit({ ...this._exitInfo, pid: isUnix ? null : (conn.pid || null) });
    } catch (error) {
      this._log(`'exit' 监听器抛错：${diagnosticError(error)}`);
    }
  }

  // spawn：关 stdin 等退出，超时杀进程树。unix：半关闭写端（end）等对端关，超时 destroy。
  // killed 表示有没有走到强杀（spawn 的杀树 / unix 的 destroy）。
  async stop() {
    const conn = this._conn;
    if (!conn || this._state === 'exited' || this._state === 'idle') {
      return { stopped: true, alreadyExited: true, killed: false, exitCode: this._exitInfo ? this._exitInfo.exitCode : null };
    }
    this._stopRequested = true;
    this._state = 'stopping';
    const isUnix = this.transport.type === 'unix';
    try {
      if (isUnix) conn.end();
      else conn.stdin.end();
    } catch (_) {}
    let exited = await this._waitExit(this.stopTimeoutMs);
    let killed = false;
    if (!exited) {
      killed = true;
      if (isUnix) {
        this._log(`半关闭 ${this.stopTimeoutMs}ms 对端还没关，destroy 连接`);
        try { conn.destroy(); } catch (_) {}
      } else {
        this._log(`关了 stdin ${this.stopTimeoutMs}ms 还没退，杀进程树 pid=${conn.pid}`);
        this._killTree(conn.pid);
      }
      exited = await this._waitExit(this.killWaitMs);
    }
    const info = this._exitInfo || {};
    return { stopped: exited, alreadyExited: false, killed, exitCode: info.exitCode ?? null, signal: info.signal ?? null };
  }

  async _killAndWait(conn, reason) {
    if (!conn || this._conn !== conn) return;
    if (this._state === 'exited') return;
    if (this.transport.type === 'unix') {
      this._log(`${reason}，断开连接`);
      try { conn.destroy(); } catch (_) {}
    } else {
      this._log(`${reason}，杀进程树 pid=${conn.pid || '?'}`);
      this._killTree(conn.pid);
    }
    await this._waitExit(this.killWaitMs);
  }

  _waitExit(ms) {
    let timer;
    return Promise.race([
      this._exitPromise.then(() => true),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
    ]).finally(() => clearTimeout(timer));
  }

  // 先递归收集整棵后代树，从叶子往根杀；最后进程组兜底。（写法借自 agy-client.js 的 _killProcessTree）
  _killTree(rootPid, signal = 'SIGKILL') {
    if (!rootPid) return;
    const seen = new Set();
    const collect = (pid, depth) => {
      if (seen.has(pid) || depth > 32) return [];
      seen.add(pid);
      let pids = [pid];
      try {
        const res = spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8', timeout: 2000 });
        for (const line of String(res.stdout || '').trim().split('\n').filter(Boolean)) {
          const childPid = Number(line);
          if (childPid) pids = pids.concat(collect(childPid, depth + 1));
        }
      } catch (_) {}
      return pids;
    };
    const pids = collect(rootPid, 0);
    for (const pid of pids.reverse()) {
      try { process.kill(pid, signal); } catch (_) {}
    }
    if (this.detached) {
      try { process.kill(-rootPid, signal); } catch (_) {}
    }
  }

  _onStderr(chunk) {
    const text = maskEmails(String(chunk));
    this._stderrTotal += text.length;
    this._stderrTail = (this._stderrTail + text).slice(-this.stderrTailChars);
    if (this.logStderr) {
      for (const line of text.split('\n')) if (line.trim()) this._log(`stderr 字符数=${line.length}`);
    }
  }

  stderrSince(mark) {
    const n = Math.min(this._stderrTotal - mark, this._stderrTail.length);
    return n > 0 ? this._stderrTail.slice(-n) : '';
  }

  writable() {
    const out = this._out();
    return Boolean(out && !out.destroyed && !out.writableEnded && !this._stdinBroken
      && this._state !== 'exited' && this._connAlive());
  }

  write(message) {
    if (!this.writable()) {
      throw new AgyUnavailableError('agy 的管道不可写（进程/连接不在或已断）', {
        code: UNAVAILABLE_CODES[this.transport.type].pipeClosed, phase: this._everReady ? 'running' : 'start',
      });
    }
    this._out().write(`${JSON.stringify(message)}\n`);
  }
}

module.exports = { AgyAcpClientTransport };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../core/contracts/runtime-identity.cjs');

// 搜索后端记忆搜索客户端。
//
// 形态选型：npm 包 1.6.3-1 无 main/exports，「程序库形态」
// 没有公开入口——走 MCP server 形态：`baoer_signal_grep_mcp --stdio`
// 子进程 + `BAOER_SIGNAL_GREP_MCP_CWD` 锁记忆 VFS 根。newline-delimited JSON-RPC，
// 纯标准库，无 SDK 依赖。
//
// 纪律：
//   · 懒启动，首次 search() 才 spawn；崩溃/退出后下次调用重新拉起；
// · 串行队列（并发 1）——搜索后端合同本就按单客户端设计；
//   · 每次调用有超时；超时视为子进程不可信，杀掉重启；
//   · 只读搜索，永不传写入类参数；结果原样返回（一页文本，先地图后取原文）。

const { spawn } = require('node:child_process');
const { baoerEvidence } = require('./heartbeat-tool-evidence');
const fs = require('node:fs');
const path = require('node:path');

const PROTOCOL_VERSION = '2025-06-18';
const MAX_STDOUT_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_AUTHORIZED_ENTRIES = 2000;
const SAFE_CHILD_ENV_KEYS = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'TZ', 'TMPDIR', 'TERM', 'NODE_ENV', 'SHELL']);

function safeChildEnv(extra = {}) {
  const out = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (val === undefined) continue;
    if (SAFE_CHILD_ENV_KEYS.has(key) || key.startsWith('LC_') || key.startsWith('XDG_')) out[key] = val;
  }
  return { ...out, ...extra };
}

function addBounded(set, value) {
  if (set.has(value)) return;
  if (set.size >= MAX_AUTHORIZED_ENTRIES) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

// Baoer 的 cwd/scope 是搜索缺省值，不是路径访问控制：显式 path/paths 可以
// 指向 cwd 外。对存在的文件解析 realpath；不存在的尾段从最深现存祖先解析，
// 这样中间目录的 symlink 也不能把后续搜索带出记忆树。
function realpathWithMissingTail(target) {
  let current = target;
  const missing = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...missing);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      try {
        if (fs.lstatSync(current).isSymbolicLink()) {
          throw new Error('记忆搜索路径越界：符号链接目标不存在');
        }
      } catch (lstatError) {
        if (lstatError.code !== 'ENOENT') throw lstatError;
      }
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

function assertMemoryPathWithinRoot(root, suppliedPath) {
  if (typeof suppliedPath !== 'string' || !suppliedPath || suppliedPath.includes('\0')) {
    throw new Error('记忆搜索路径越界：路径必须是非空文本');
  }
  // .. 与 symlink/.. 组合在不同路径归一化层的解释可能不同；搜索合同只要求
  // VFS 根下的子路径，拒绝上行段可避免校验路径与 Baoer 打开路径分叉。
  if (suppliedPath.split(/[\\/]/).includes('..')) {
    throw new Error('记忆搜索路径越界：不能上行到父目录');
  }
  const target = path.isAbsolute(suppliedPath)
    ? suppliedPath
    : `${root}${path.sep}${suppliedPath}`;
  const resolved = realpathWithMissingTail(target);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error('记忆搜索路径越界：目标不在记忆文件树内');
  }
}

class BaoerSearchClient {
  constructor({ command, cwd, timeoutMs = 30_000, log = () => {} } = {}) {
    if (!command || !cwd) throw new Error('BaoerSearchClient 缺少 command/cwd');
    this.command = String(command);
    this.cwd = String(cwd);
    this.root = null;
    this.timeoutMs = Math.max(5_000, Number(timeoutMs) || 30_000);
    this.log = log;
    this.child = null;
    this.initialized = null; // Promise，握手完成
    this.buffer = '';
    this.pending = new Map();
    this.nextId = 1;
    this.queue = Promise.resolve();
    this.authorizedCursors = new Set();
    this.authorizedOperations = new Set();
  }

  _spawn() {
    // Baoer 的游标绑定当前子进程保留的快照。进程一换，旧游标不可续取。
    this.authorizedCursors.clear(); this.authorizedOperations.clear();
    const child = spawn(this.command, ['--stdio'], {
      env: safeChildEnv({ BAOER_SIGNAL_GREP_MCP_CWD: this.root, SIFT_LIGHT_MCP_CWD: this.root }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk) => this._onData(chunk));
    child.stderr.on('data', (chunk) => {
      const line = String(chunk).trim();
      if (line) this.log(`[baoer] ${line.slice(0, 300)}`);
    });
    child.on('exit', (code, signal) => {
      this.log(`[baoer] 子进程退出 code=${code} signal=${signal}（下次调用重启）`);
      // 只有「现任进程」的退出才清 pending：超时分支会先杀旧进程再由下次调用
      // 换新进程，旧进程的 exit 事件是异步迟到的——那时 pending 里挂的已经是
      // 新进程的握手/请求，一刀清空会把无辜的新请求全部误杀。
      if (this.child === child) {
        for (const [, entry] of this.pending) entry.reject(new Error('搜索组件搜索进程已退出'));
        this.pending.clear();
        this.child = null;
        this.initialized = null;
        this.authorizedCursors.clear(); this.authorizedOperations.clear();
      }
    });
    // 子进程刚死或关了 stdin 时再写，EPIPE 落在 stdin 上；没人接就是未捕获异常，整个引擎退出。
    // 接住：记日志，这条管子上在途的请求全部失败（不吞），丢掉这个子进程，下次调用重新拉起。
    child.stdin.on('error', (error) => {
      this.log(`[baoer] 子进程 stdin 写入失败：${error.message}（在途请求失败，下次调用重启）`);
      if (this.child !== child) return;
      for (const [, entry] of this.pending) entry.reject(new Error(`搜索组件搜索进程写入失败：${error.message}`));
      this.pending.clear();
      this.child = null;
      this.initialized = null;
      this.authorizedCursors.clear(); this.authorizedOperations.clear();
      try { child.kill(); } catch (_) { /* 已死 */ }
    });
    child.on('error', (error) => {
      this.log(`[baoer] 子进程启动失败：${error.message}`);
      if (this.child === child) {
        this.child = null;
        this.initialized = null;
      }
    });
    this.child = child;
    this.buffer = '';
  }

  _onData(chunk) {
    this.buffer += String(chunk);
    if (Buffer.byteLength(this.buffer, 'utf8') > MAX_STDOUT_BUFFER_BYTES) {
      const child = this.child;
      this.buffer = '';
      if (child) {
        for (const [, entry] of this.pending) entry.reject(new Error('搜索组件输出超过上限，已断开'));
        this.pending.clear();
        this.child = null;
        this.initialized = null;
        this.authorizedCursors.clear();
        this.authorizedOperations.clear();
        try { child.kill(); } catch (_) {}
      }
      return;
    }
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch (_) { continue; }
      if (message.id != null && this.pending.has(message.id)) {
        const entry = this.pending.get(message.id);
        this.pending.delete(message.id);
        entry.resolve(message);
      }
    }
  }

  _request(method, params, timeoutMs, signal = null) {
    signal?.throwIfAborted();
    if (!this.child) throw new Error('搜索组件搜索进程未启动');
    const id = this.nextId++;
    const child = this.child;
    return new Promise((resolve, reject) => {
      const abort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        // This child performs read-only searches; stop its abandoned computation,
        // not the ordinary request queued behind it. Late exit cannot kill a new child.
        try { child.kill(); } catch (_) {}
        if (this.child === child) {
          this.child = null; this.initialized = null; this.authorizedCursors.clear(); this.authorizedOperations.clear();
        }
        entry.reject(signal.reason);
      };
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          // 超时的进程状态不可信：杀掉并立刻清空句柄（不等异步 exit 事件），
          // 下次调用保证重新 spawn+握手
          try { child.kill(); } catch (_) { /* 已死 */ }
          if (this.child === child) {
            this.child = null;
            this.initialized = null;
            this.authorizedCursors.clear(); this.authorizedOperations.clear();
          }
          signal?.removeEventListener('abort', abort);
          reject(new Error(`搜索组件搜索超时（${timeoutMs}ms）：${method}`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (message) => { clearTimeout(timer); signal?.removeEventListener('abort', abort); resolve(message); },
        reject: (error) => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(error); },
      });
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  _notify(method, params = {}) {
    if (!this.child) return;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async _ensureReady(signal = null) {
    signal?.throwIfAborted();
    if (this.child && this.initialized) return this.initialized;
    this._spawn();
    this.initialized = (async () => {
      const init = await this._request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: `${runtimeName('agentKey')}-engine`, version: '1.0' },
      }, this.timeoutMs, signal);
      if (init.error) throw new Error(`搜索组件握手失败：${init.error.message || JSON.stringify(init.error)}`);
      this._notify('notifications/initialized');
      this.toolName = init.result?.serverInfo?.name === 'sift-light'
        ? 'sift-light' : 'baoer_signal_grep';
      return true;
    })();
    return this.initialized;
  }

  // 串行执行一次搜索；返回搜索后端的整页文本
  search(args, { signal = null, withEvidence = false } = {}) {
    const run = async () => {
      signal?.throwIfAborted();
      const root = this.root || (this.root = fs.realpathSync.native(this.cwd));
      if (args?.path != null) assertMemoryPathWithinRoot(root, args.path);
      if (args?.paths != null) {
        if (!Array.isArray(args.paths)) throw new Error('记忆搜索路径越界：paths 必须是数组');
        for (const candidate of args.paths) assertMemoryPathWithinRoot(root, candidate);
      }
      for (const cursor of [args?.cursor, args?.sourceCursor]) {
        if (cursor && (!this.child || !this.authorizedCursors.has(cursor))) {
          throw new Error('未知记忆搜索游标：请先在当前记忆文件树内搜索');
        }
      }
      if (args?.operationId && (!this.child || !this.authorizedOperations.has(args.operationId))) {
        throw new Error('未知记忆搜索操作：请照抄当前搜索返回的 operationId');
      }
      await this._ensureReady(signal);
      signal?.throwIfAborted();
      const response = await this._request('tools/call', {
        name: this.toolName,
        arguments: args,
      }, this.timeoutMs, signal);
      if (response.error) {
        throw new Error(`搜索组件搜索失败：${response.error.message || JSON.stringify(response.error)}`);
      }
      const text = response.result?.content?.[0]?.text;
      if (typeof text !== 'string') throw new Error('搜索组件返回了无法解析的结果形状');
      if (response.result?.isError !== true) {
        // 返回页里既有自然语言 cursor 提示，也有 Next request JSON；仅接受
        // 本客户端安全搜索真实返回过的游标，阻止外部/伪造快照绕过 path 校验。
        for (const match of text.matchAll(/\b([A-Za-z0-9_-]+\.(?:summary|matches|inspect)\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g)) {
          addBounded(this.authorizedCursors, match[1]);
        }
        // Semantic evidence cursors must also originate from this process.
        for (const match of text.matchAll(/(?:cursor="|"cursor"\s*:\s*")([A-Za-z0-9_-]+\.analysis\.[A-Za-z0-9_-]+)"/g)) {
          addBounded(this.authorizedCursors, match[1]);
        }
        for (const match of text.matchAll(/"sourceCursor"\s*:\s*"([A-Za-z0-9_.-]+)"/g)) {
          addBounded(this.authorizedCursors, match[1]);
        }
        for (const match of text.matchAll(/"operationId"\s*:\s*"([A-Za-z0-9_-]+)"/g)) {
          addBounded(this.authorizedOperations, match[1]);
        }

      }
      const evidence = withEvidence ? baoerEvidence(response.result) : null;
      return { text, isError: response.result?.isError === true, ...(evidence ? { heartbeatEvidence: evidence } : {}) };
    };
    const next = this.queue.then(run, run);
    // 队列本身永不 reject（失败传给调用方，不阻塞后续调用）
    this.queue = next.then(() => {}, () => {});
    if (!signal) return next;
    // Cancel a queued caller promptly without interrupting a different active read.
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      next.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
  }

  stop() {
    if (this.child) {
      try { this.child.kill(); } catch (_) { /* 已死 */ }
      this.child = null;
      this.initialized = null;
    }
    this.authorizedCursors.clear(); this.authorizedOperations.clear();
  }
}

module.exports = { BaoerSearchClient };

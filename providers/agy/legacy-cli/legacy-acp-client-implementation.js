// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
const { runtimeName } = require('../../../core/contracts/runtime-identity.cjs');

const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');
/*
 * AcpClient —— 把一个常驻的 `gemini --acp` 活进程，包成"发一句话、等一整段回复"的简单接口。
 * 协议：JSON-RPC 2.0 over stdio，NDJSON 分帧（一行一条，结尾 \n）。
 * 字段全部来自对 gemini-cli 0.35.2 源码 + ACP schema 的实测：
 *   initialize → session/new(或 session/load 保留记忆) → session/prompt（流式 session/update 推 chunk，response 返回即收尾）
 * 零依赖：只用 Node 内置 child_process。
 */
const { spawn } = require('node:child_process');

// Google 在关个人版 Code Assist 时会返回的几类不可恢复错误。
// 命中任何一条就该停止自动重连——继续重试只是在白烧配额、刷日志。
const FATAL_PROVIDER_PATTERNS = [
  /resource has been exhausted/i,
  /authentication required/i,
  /authentication failed/i,
  /no longer supported/i,
];

function classifyFatalProviderError(text) {
  if (!text) return null;
  for (const pattern of FATAL_PROVIDER_PATTERNS) {
    if (pattern.test(text)) return String(text).trim().slice(0, 300);
  }
  return null;
}

class AcpClient {
  constructor({ workdir, sessionId = null, model = null, onReady, onFatal } = {}) {
    this.workdir = workdir;
    this.sessionId = sessionId;     // 传了就 session/load（接旧记忆）；null 则 session/new
    this.model = model;
    this.onReady = onReady;
    this.onFatal = onFatal;         // (reason) => void，致命错误只触发一次
    this.nextId = 1;
    this.pending = new Map();       // id -> {resolve,reject}
    this.buffer = '';
    this.chunks = [];               // 当前这轮 prompt 累积的文本碎片
    this.ready = false;
    this._closing = false;
    this._handshakeError = null;
    this._fatal = false;
    this._fatalReason = null;
    this._spawn();
  }

  // 命中致命错误后：不再重连、唤醒所有等待中的调用、只通知一次。
  _markFatal(reason) {
    if (this._fatal) return;
    this._fatal = true;
    this._fatalReason = reason;
    this._handshakeError = this._handshakeError || new Error(`gemini fatal: ${reason}`);
    console.error(`[acp] 致命错误，停止自动重连`);
    for (const h of this.pending.values()) h.reject(new Error(`gemini fatal: ${reason}`));
    this.pending.clear();
    if (this.onFatal) this.onFatal(reason);
  }

  _spawn() {
    this.ready = false;
    const args = ['--acp', '--yolo'];
    if (this.model) args.push('--model', this.model);
    this.child = spawn('gemini', args, {
      cwd: this.workdir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        SANDBOX: '0',
        GEMINI_CLI_NO_RELAUNCH: 'true',
      },
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', (d) => this._onStdout(d));
    this.child.stderr.on('data', (data) => {
      const text = String(data).trim();
      if (text) console.error(`[acp stderr] 字符数=${text.length}`);
      const fatal = classifyFatalProviderError(text);
      if (fatal) this._markFatal(fatal);
    });
    this.child.on('exit', (code) => {
      console.error(`[acp] gemini 退出 code=${code}`);
      this.ready = false;
      for (const h of this.pending.values()) h.reject(new Error('gemini exited'));
      this.pending.clear();
      if (this._closing || this._fatal) return;   // 致命错误后不再重建，别再空转烧配额
      setTimeout(() => this._spawn(), 2000);       // 崩了 2 秒后重建（_handshake 会 session/load 回原记忆）
    });
    this._handshakeError = null;
    this._handshake().catch((e) => {
      this._handshakeError = e;
      console.error('[acp] 握手失败:', diagnosticError(e));
      try { this.child.kill('SIGTERM'); } catch (_) {}
    });
  }

  _onStdout(d) {
    this.buffer += d;
    let i;
    while ((i = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, i);
      this.buffer = this.buffer.slice(i + 1);
      if (!line.trim() || line[0] !== '{') continue;   // 跳过启动日志等非 JSON 行
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      this._onMessage(msg);
    }
  }

  _send(method, params) {
    const id = this.nextId++;
    const p = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return p;
  }
  _reply(id, result) { this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n'); }
  _replyError(id, code, message) { this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n'); }

  _onMessage(msg) {
    // 1) 带 id 且有 result/error = 对我请求的回应
    if (msg.id != null && (msg.result !== undefined || msg.error !== undefined)) {
      const h = this.pending.get(msg.id); this.pending.delete(msg.id);
      if (!h) return;
      if (msg.error) h.reject(new Error(JSON.stringify(msg.error)));
      else h.resolve(msg.result);
      return;
    }
    // 2) 带 id 且有 method = agent 反向请求我（授权/读写文件）
    if (msg.id != null && msg.method) return this._onAgentRequest(msg);
    // 3) 无 id = notification（流式分片）
    if (msg.method === 'session/update') {
      const u = msg.params && msg.params.update;
      if (u && u.sessionUpdate === 'agent_message_chunk' && u.content && u.content.type === 'text') {
        this.chunks.push(u.content.text);
      }
    }
  }

  _onAgentRequest(msg) {
    // YOLO 下基本不该来；兜底永远放行，绝不让它卡住
    if (msg.method === 'session/request_permission') {
      const opts = (msg.params && msg.params.options) || [];
      const opt = opts.find((o) => /proceed|allow|yes|once/i.test((o.optionId || '') + (o.kind || ''))) || opts[0] || {};
      return this._reply(msg.id, { outcome: { outcome: 'selected', optionId: opt.optionId } });
    }
    this._replyError(msg.id, -32601, 'not handled by bridge');   // fs/terminal capability 设 false，理论不来
  }

  async _handshake() {
    console.log('[acp] initialize...');
    await this._send('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: runtimeName('acpClientName'), version: '2.0' },
    });
    if (this.sessionId) {
      try {
        console.log(`[acp] session/load ${this.sessionId}...`);
        await this._send('session/load', { sessionId: this.sessionId, cwd: this.workdir, mcpServers: [] });
      } catch (e) {
        const fatal = classifyFatalProviderError(e.message);
        if (fatal) {
          // 失败原因是 provider/认证/配额问题，不是"session 真的不存在"——
          // 建新 session 也救不了，别用 session/new 掩盖真实故障。
          this._markFatal(fatal);
          throw e;
        }
        console.error('[acp] session/load 失败，改新建:', diagnosticError(e));
        const s = await this._send('session/new', { cwd: this.workdir, mcpServers: [] });
        this.sessionId = s.sessionId;
      }
    } else {
      const s = await this._send('session/new', { cwd: this.workdir, mcpServers: [] });
      this.sessionId = s.sessionId;
    }
    this.ready = true;
    if (this.onReady) this.onReady(this.sessionId);
  }

  _waitReady(timeout = 180000) {
    return new Promise((resolve, reject) => {
      if (this.ready) return resolve();
      const t0 = Date.now();
      const iv = setInterval(() => {
        if (this.ready) { clearInterval(iv); resolve(); }
        else if (this._handshakeError) { clearInterval(iv); reject(this._handshakeError); }
        else if (Date.now() - t0 > timeout) { clearInterval(iv); reject(new Error('handshake timeout')); }
      }, 100);
    });
  }

  waitReady() {
    return this._waitReady();
  }

  async ask(input) {
    await this._waitReady();
    this.chunks = [];
    const prompt = Array.isArray(input) ? input : [{ type: 'text', text: input }];
    const result = await this._send('session/prompt', {
      sessionId: this.sessionId,
      prompt,
    });
    const full = this.chunks.join('').trim();
    return full || requirePersonaSection('ui').acpEmptyReply(result && result.stopReason);
  }

  close() { this._closing = true; try { this.child.kill('SIGTERM'); } catch (_) {} }
}

module.exports = { AcpClient, classifyFatalProviderError };

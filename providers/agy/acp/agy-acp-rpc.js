// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const { AgyTimeoutError, AgyAuthError, AgyQuotaError, AgyBusyError, AgyProtocolError, classifyAgyError, maskEmails, maskDeep } = require('./agy-acp-errors.js');

class AgyAcpRpc {
  constructor({ requestTimeoutMs, write, phase, stderrMark, stderrSince, onAgentRequest, onUpdate, log }) {
    this.requestTimeoutMs = requestTimeoutMs;
    this.write = write;
    this.phase = phase;
    this.stderrMark = stderrMark;
    this.stderrSince = stderrSince;
    this.onAgentRequest = onAgentRequest;
    this.onUpdate = onUpdate;
    this._log = log;
    this._pending = new Map();
    this._nextId = 1;
  }

  nextId() { return this._nextId++; }

  add(id, entry) { this._pending.set(String(id), entry); }
  drop(id) { this._pending.delete(String(id)); }

  rejectAll(makeError) {
    const pending = [...this._pending.values()];
    this._pending.clear();
    for (const entry of pending) {
      if (entry.timer) clearTimeout(entry.timer);
      try { entry.reject(makeError(entry.method)); } catch (_) {}
    }
  }

  safeWrite(message, label) {
    try {
      this.write(message);
      return true;
    } catch (error) {
      this._log(`${label || '写'}失败：${diagnosticError(error)}`);
      return false;
    }
  }

  request(method, params, { timeoutMs = this.requestTimeoutMs, phase } = {}) {
    return new Promise((resolve, reject) => {
      const id = this.nextId();
      const key = String(id);
      const entry = {
        id, method, resolve, reject, timer: null,
        phase: phase || (this.phase()),
        stderrMark: this.stderrMark(),
      };
      entry.timer = setTimeout(() => {
        if (this._pending.get(key) !== entry) return;
        this._pending.delete(key);
        reject(new AgyTimeoutError(`${method} ${timeoutMs}ms 没有回应`, {
          code: entry.phase === 'start' && method === 'initialize' ? 'AGY_START_TIMEOUT' : 'AGY_REQUEST_TIMEOUT',
          phase: entry.phase, raw: { stderr: this.stderrSince(entry.stderrMark) },
        }));
      }, timeoutMs);
      this._pending.set(key, entry);
      try {
        this.write({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        clearTimeout(entry.timer);
        this._pending.delete(key);
        reject(error);
      }
    });
  }

  _rpcError(entry, error) {
    const rpc = error && typeof error === 'object' ? error : { message: String(error) };
    const stderr = this.stderrSince(entry.stderrMark);
    const kind = classifyAgyError(rpc, stderr);
    const Cls = kind === 'auth' ? AgyAuthError : kind === 'quota' ? AgyQuotaError : kind === 'busy' ? AgyBusyError : AgyProtocolError;
    const code = kind === 'auth' ? 'AGY_AUTH' : kind === 'quota' ? 'AGY_QUOTA' : kind === 'busy' ? 'AGY_BUSY' : 'AGY_RPC_ERROR';
    const err = new Cls(maskEmails(`${entry.method} 失败：[${rpc.code}] ${rpc.message || ''}`), {
      code, phase: entry.phase, raw: { error: maskDeep(rpc), stderr },
    });
    err.rpcCode = rpc.code;
    return err;
  }

  receive(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch (_) {
      this._log(`stdout 非 JSON 行，已忽略（${trimmed.length} 字）`);
      return;
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      this._log(`stdout 收到不是对象的 JSON，已忽略（${trimmed.length} 字）`);
      return;
    }
    try {
      const hasMethod = typeof message.method === 'string';
      const hasId = message.id !== undefined && message.id !== null;
      if (hasMethod && hasId) this.onAgentRequest(message);
      else if (hasMethod) this._onNotification(message);
      else if (hasId) this._onResponse(message);
      else this._log('收到既没有 method 也没有 id 的报文，已忽略');
    } catch (error) {
      this._log(`处理报文出错（已吞掉）：${diagnosticError(error)}`);
    }
  }

  _onResponse(message) {
    const key = String(message.id);
    const entry = this._pending.get(key);
    if (!entry) {
      this._log(`收到没人等的回应 id=${key}，已忽略`);
      return;
    }
    this._pending.delete(key);
    if (entry.timer) clearTimeout(entry.timer);
    if (message.error !== undefined && message.error !== null) entry.reject(this._rpcError(entry, message.error));
    else entry.resolve(message.result);
  }

  _onNotification(message) {
    if (message.method === 'session/update') {
      const params = message.params || {};
      this.onUpdate(params.sessionId, params.update || {});
      return;
    }
    this._log(`未处理的通知 ${message.method}`);
  }
}

module.exports = { AgyAcpRpc };

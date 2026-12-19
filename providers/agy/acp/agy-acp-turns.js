// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const { AgyTimeoutError, AgyProtocolError, classifyAgyError } = require('./agy-acp-errors.js');
const { shortId, pickPermissionOutcome } = require('./agy-acp-wire-types.js');
const { mergeToolCall } = require('./agy-acp-sessions.js');
const { defuseGoalBlocks, stripGoalMarkers } = require('./agy-goal-guard.js');

class AgyAcpTurns {
  constructor({ turnTimeoutMs, cancelGraceMs, permissionTimeoutMs, desyncEvictMs = 60_000, permissionHandler, rpc, writable, assertReady, session, log }) {
    this.turnTimeoutMs = turnTimeoutMs;
    this.cancelGraceMs = cancelGraceMs;
    this.permissionTimeoutMs = permissionTimeoutMs;
    this.desyncEvictMs = Number.isFinite(Number(desyncEvictMs)) && Number(desyncEvictMs) >= 0 ? Number(desyncEvictMs) : 60_000;
    this.permissionHandler = permissionHandler;
    this.rpc = rpc;
    this._writable = writable;
    this.assertReady = assertReady;
    this.session = session;
    this._log = log;
    this._turns = new Map();
  }

  get(sessionId) { return this._turns.get(sessionId); }
  active(sessionId) { return this._turns.get(sessionId); }

  abortAll(makeError) {
    for (const turn of [...this._turns.values()]) {
      if (turn.evictTimer) { clearTimeout(turn.evictTimer); turn.evictTimer = null; }
      try { turn.finish(makeError('session/prompt')); } catch (_) {}
    }
    this._turns.clear();
  }

  routeAgentRequest(message) {
    if (message.method === 'session/request_permission') {
      this._handlePermission(message).catch((error) => this._log(`处理权限请求出错（已吞掉）：${diagnosticError(error)}`));
      return;
    }
    this._log(`未知的 agent→client 请求 ${message.method}，回 -32601`);
    this.rpc.safeWrite({
      jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` },
    }, '回 -32601');
  }

  async _handlePermission(message) {
    const params = message.params || {};
    const sessionId = params.sessionId;
    const toolCall = params.toolCall || {};
    const turn = this._turns.get(sessionId);
    let decision = 'deny';
    let reason = '没有 onPermission';
    const handler = this.permissionHandler();
    if (typeof handler === 'function') {
      let timer;
      try {
        const answer = await Promise.race([
          Promise.resolve().then(() => handler({
            sessionId, toolCall, options: params.options, turnContext: turn ? turn.turnContext : undefined,
          })),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`onPermission ${this.permissionTimeoutMs}ms 没答`)), this.permissionTimeoutMs);
          }),
        ]);
        decision = answer === 'allow' ? 'allow' : 'deny';
        reason = `onPermission → ${answer}`;
      } catch (error) {
        decision = 'deny';
        reason = `onPermission 失败：${error && error.message}`;
      } finally {
        clearTimeout(timer);
      }
    }
    const outcome = pickPermissionOutcome(params.options, decision);
    const name = toolCall.name || toolCall.title || null;
    if (turn) {
      if (toolCall.toolCallId) mergeToolCall(turn, toolCall);
      turn.permissionRequests.push({
        toolCallId: toolCall.toolCallId || null, name, rawInput: toolCall.rawInput ?? toolCall.args ?? null, decision,
      });
    }
    this._log(`权限请求 ${shortId(sessionId)} ${name || '?'} → ${decision}（${reason}）`);
    this.rpc.safeWrite({ jsonrpc: '2.0', id: message.id, result: { outcome } }, '回权限请求');
  }

  // ---------- 会话 ----------
  // 一轮。input：字符串，或 ACP 内容块数组（[{type:'text',text}, {type:'image',...}]）。
  async prompt(sessionId, input, { signal, onChunk, onThought, onToolCall, turnContext } = {}) {
    this.assertReady();
    let blocks;
    if (typeof input === 'string') blocks = [{ type: 'text', text: input }];
    else if (Array.isArray(input) && input.every((b) => b && typeof b === 'object' && typeof b.type === 'string')) blocks = input;
    else throw new AgyProtocolError('prompt 的 input 要是字符串或内容块数组', { code: 'AGY_BAD_INPUT' });
    const defused = defuseGoalBlocks(blocks);
    blocks = defused.blocks;
    const sess = this.session(sessionId);
    if (!sess || !sess.attached) {
      throw new AgyProtocolError(`会话 ${shortId(sessionId)} 没在当前进程上建或续接过`, { code: 'AGY_SESSION_NOT_ATTACHED' });
    }
    if (this._turns.has(sessionId)) {
      throw new AgyProtocolError(`会话 ${shortId(sessionId)} 已有一轮在途，不许并发`, { code: 'AGY_SESSION_BUSY' });
    }
    const inputChars = blocks.reduce((n, b) => n + (typeof b.text === 'string' ? b.text.length : 0), 0);
    const emptyResult = (stopReason) => ({
      text: '', stopReason, usage: null, contextUsed: sess.lastUsage ? sess.lastUsage.used : null,
      contextSize: sess.lastUsage ? sess.lastUsage.size : null, toolCalls: [], permissionRequests: [], hint: null,
    });
    if (signal && signal.aborted) {
      this._log(`prompt ${shortId(sessionId)} 还没送就被取消了`);
      return emptyResult('cancelled');
    }

    let resolveSettled;
    const turn = {
      sessionId, text: '', thoughtChars: 0, toolCalls: new Map(), permissionRequests: [],
      contextUsed: null, contextSize: null, onChunk, onThought, onToolCall, turnContext,
      cancelRequested: false, callerSettled: false, timers: [], finish: null,
      settled: new Promise((resolve) => { resolveSettled = resolve; }),
    };
    this._turns.set(sessionId, turn);
    const startedAt = Date.now();
    const stderrMark = this.rpc.stderrMark();
    const releaseSlot = () => {
      if (turn.evictTimer) { clearTimeout(turn.evictTimer); turn.evictTimer = null; }
      if (this._turns.get(sessionId) === turn) this._turns.delete(sessionId);
    };

    return new Promise((resolve, reject) => {
      let onAbort = null;
      const finish = (error, value) => {
        if (turn.callerSettled) return;
        turn.callerSettled = true;
        for (const t of turn.timers) clearTimeout(t);
        if (signal && onAbort) {
          try { signal.removeEventListener('abort', onAbort); } catch (_) {}
        }
        resolveSettled();
        if (error) reject(error);
        else resolve(value);
      };
      turn.finish = finish;

      const id = this.rpc.nextId();
      const entry = {
        id, method: 'session/prompt', phase: 'running', stderrMark, timer: null,
        resolve: (result) => {
          releaseSlot();
          const r = result || {};
          sess.lastTurnUsage = r.usage || null;
          sess.lastStopReason = r.stopReason || null;
          const stderr = this.rpc.stderrSince(stderrMark);
          const stripped = stripGoalMarkers(turn.text);
          if (defused.count || stripped.count) {
            this._log(`prompt ${shortId(sessionId)} /goal 防误触：送出前改写 ${defused.count} 处，回复删记号 ${stripped.count} 个`);
          }
          const value = {
            text: stripped.text,
            stopReason: r.stopReason || null,
            usage: r.usage || null,
            contextUsed: turn.contextUsed ?? (sess.lastUsage ? sess.lastUsage.used : null),
            contextSize: turn.contextSize ?? (sess.lastUsage ? sess.lastUsage.size : null),
            toolCalls: [...turn.toolCalls.values()],
            permissionRequests: turn.permissionRequests.slice(),
            hint: stderr ? classifyAgyError({}, stderr) : null,
          };
          this._log(`prompt ${shortId(sessionId)} 收尾 ${value.stopReason} 输入 ${inputChars} 字 输出 ${value.text.length} 字 思考 ${turn.thoughtChars} 字 工具 ${value.toolCalls.length} 个 上下文 ${value.contextUsed}/${value.contextSize} 用时 ${Date.now() - startedAt}ms${turn.callerSettled ? '（调用方已放弃，迟到的收尾）' : ''}`);
          finish(null, value);
        },
        reject: (error) => {
          releaseSlot();
          this._log(`prompt ${shortId(sessionId)} 失败：${diagnosticError(error)}`);
          finish(error);
        },
      };
      this.rpc.add(id, entry);
      try {
        this.rpc.write({ jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId, prompt: blocks } });
      } catch (error) {
        this.rpc.drop(id);
        releaseSlot();
        finish(error);
        return;
      }
      this._log(`prompt ${shortId(sessionId)} 送出 ${blocks.length} 块 ${inputChars} 字`);

      const scheduleDesyncEvict = () => {
        if (turn.evictScheduled) return;
        turn.evictScheduled = true;
        // 立刻释放已积攒的大文本/工具调用状态，保留短时防 steer 占位，超时后兜底清槽与 rpc._pending。
        turn.text = '';
        turn.toolCalls?.clear?.();
        const evictTimer = setTimeout(() => {
          turn.evictTimer = null;
          this.rpc.drop(id);
          releaseSlot();
          if (sess) sess.desynced = true;
        }, this.desyncEvictMs);
        evictTimer.unref?.();
        turn.evictTimer = evictTimer;
      };

      const requestCancel = (why) => {
        if (turn.cancelRequested || turn.callerSettled) return;
        turn.cancelRequested = true;
        this._log(`prompt ${shortId(sessionId)} 发 session/cancel（${why}）`);
        this._sendCancel(sessionId);
        turn.timers.push(setTimeout(() => {
          scheduleDesyncEvict();
          finish(new AgyTimeoutError(`session/cancel 之后 ${this.cancelGraceMs}ms 还没收尾`, {
            code: 'AGY_CANCEL_TIMEOUT', raw: { stderr: this.rpc.stderrSince(stderrMark) },
          }));
        }, this.cancelGraceMs));
      };
      turn.requestCancel = requestCancel;

      turn.timers.push(setTimeout(() => {
        if (turn.callerSettled) return;
        this._log(`prompt ${shortId(sessionId)} 超过 ${this.turnTimeoutMs}ms，发 cancel 并放弃`);
        if (!turn.cancelRequested) {
          turn.cancelRequested = true;
          this._sendCancel(sessionId);
        }
        scheduleDesyncEvict();
        finish(new AgyTimeoutError(`session/prompt 超过 ${this.turnTimeoutMs}ms`, {
          code: 'AGY_TURN_TIMEOUT', raw: { stderr: this.rpc.stderrSince(stderrMark) },
        }));
      }, this.turnTimeoutMs));

      if (signal) {
        onAbort = () => requestCancel('signal');
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  _sendCancel(sessionId) {
    this.rpc.safeWrite({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }, '发 session/cancel');
  }

  // 打断在途的一轮，等它收尾（正常收尾或 cancelGraceMs 超时都算结束）。不抛错。
  async cancel(sessionId) {
    const turn = this._turns.get(sessionId);
    if (!turn || turn.callerSettled) {
      if (this._writable()) this._sendCancel(sessionId);
      return { cancelled: false };
    }
    turn.requestCancel('cancel()');
    await turn.settled;
    return { cancelled: true };
  }
}

module.exports = { AgyAcpTurns };

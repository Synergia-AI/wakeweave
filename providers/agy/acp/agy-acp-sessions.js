// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const { AgyProtocolError, maskDeep } = require('./agy-acp-errors.js');
const { contentText, shortId, planConfigModelSwitch, findConfigOption, optionValues } = require('./agy-acp-wire-types.js');

function mergeToolCall(turn, update) {
  const id = update.toolCallId;
  if (!id) return null;
  const prev = turn.toolCalls.get(id) || { toolCallId: id, name: null, kind: null, title: null, status: null, rawInput: null };
  const next = {
    toolCallId: id,
    name: update.name ?? prev.name,
    kind: update.kind ?? prev.kind,
    title: update.title ?? prev.title,
    status: update.status ?? prev.status,
    rawInput: update.rawInput ?? update.args ?? prev.rawInput,
  };
  turn.toolCalls.set(id, next);
  return next;
}


class AgyAcpSessions {
  constructor({ cwd, request, assertReady, activeTurn, log }) {
    this.cwd = cwd;
    this.request = request;
    this.assertReady = assertReady;
    this.activeTurn = activeTurn;
    this._log = log;
    this._sessions = new Map();
    this._unknownUpdateKinds = new Set();
  }

  get(sessionId) { return this._sessions.get(sessionId); }

  forget(sessionId) {
    if (!sessionId) return false;
    return this._sessions.delete(sessionId);
  }

  detachAll() {
    for (const sess of this._sessions.values()) sess.attached = false;
  }

  _session(sessionId) {
    let sess = this._sessions.get(sessionId);
    if (!sess) {
      sess = {
        sessionId, attached: false, currentModelId: null, availableModelIds: [], configOptions: [],
        lastUsage: null, lastTurnUsage: null, lastStopReason: null, title: null, availableCommands: [],
      };
      this._sessions.set(sessionId, sess);
    }
    return sess;
  }

  update(sessionId, update) {
    if (!sessionId) return;
    const kind = update.sessionUpdate;
    const sess = this._session(sessionId);
    const turn = this.activeTurn(sessionId);
    const live = turn && !turn.callerSettled;
    switch (kind) {
      case 'usage_update': {
        const used = Number(update.used);
        const size = Number(update.size);
        sess.lastUsage = {
          used: Number.isFinite(used) ? used : null,
          size: Number.isFinite(size) ? size : null,
          at: new Date().toISOString(),
        };
        if (turn) {
          turn.contextUsed = sess.lastUsage.used;
          turn.contextSize = sess.lastUsage.size;
        }
        break;
      }
      case 'agent_message_chunk': {
        const text = contentText(update.content);
        if (live && text) {
          turn.text += text;
          this._callSafe(turn.onChunk, text, 'onChunk');
        }
        break;
      }
      case 'agent_thought_chunk': {
        const text = contentText(update.content);
        if (live && text) {
          turn.thoughtChars += text.length;
          this._callSafe(turn.onThought, text, 'onThought');
        }
        break;
      }
      case 'tool_call':
      case 'tool_call_update': {
        if (turn) {
          const call = mergeToolCall(turn, update);
          if (live && call) this._callSafe(turn.onToolCall, { ...call, update: kind }, 'onToolCall');
        }
        break;
      }
      case 'session_info_update':
        if (typeof update.title === 'string') sess.title = update.title;
        break;
      case 'available_commands_update':
        sess.availableCommands = (Array.isArray(update.availableCommands) ? update.availableCommands : [])
          .map((c) => c && c.name).filter(Boolean);
        break;
      case 'config_option_update':
        // 真机切模型后会发。形状没完整见过：认 configOptions 数组、单个 configOption、或直接带 currentModelId/modelId
        this._applyConfigOptionUpdate(sess, update);
        break;
      case 'user_message_chunk':
        break; // session/load 回放才有，resume 不回放
      default:
        if (!this._unknownUpdateKinds.has(kind)) {
          this._unknownUpdateKinds.add(kind);
          this._log(`没见过的 session/update 类型 ${kind}，已忽略`);
        }
    }
  }

  _applyConfigOptionUpdate(sess, update) {
    if (Array.isArray(update.configOptions)) {
      sess.configOptions = update.configOptions;
    } else if (update.configOption && update.configOption.id) {
      const list = Array.isArray(sess.configOptions) ? sess.configOptions.slice() : [];
      const i = list.findIndex((o) => o && o.id === update.configOption.id);
      if (i >= 0) list[i] = update.configOption; else list.push(update.configOption);
      sess.configOptions = list;
    }
    const direct = update.currentModelId || update.modelId
      || (update.models && update.models.currentModelId);
    if (typeof direct === 'string' && direct) {
      sess.currentModelId = direct;
      return;
    }
    // 从 configOptions 推：model 的当前值（不带档位）+ thought_level 的当前值，拼出来在可用列表里才认
    const modelOpt = findConfigOption(sess.configOptions, 'model');
    const base = modelOpt && typeof modelOpt.currentValue === 'string' ? modelOpt.currentValue : null;
    if (!base) return;
    const levelOpt = findConfigOption(sess.configOptions, 'thought_level');
    const level = levelOpt && typeof levelOpt.currentValue === 'string' ? levelOpt.currentValue : null;
    const known = sess.availableModelIds;
    const candidates = [level ? `${base}-${level}` : null, base].filter(Boolean);
    const hit = candidates.find((c) => !known.length || known.includes(c));
    if (hit) sess.currentModelId = hit;
  }

  _callSafe(fn, arg, label) {
    if (typeof fn !== 'function') return;
    try {
      const r = fn(arg);
      if (r && typeof r.then === 'function') r.then(null, (error) => this._log(`${label} 回调异步出错（已吞掉）：${diagnosticError(error)}`));
    } catch (error) {
      this._log(`${label} 回调出错（已吞掉）：${diagnosticError(error)}`);
    }
  }

  _registerSession(sessionId, result) {
    const sess = this._session(sessionId);
    sess.attached = true;
    const models = result && result.models;
    if (models) {
      if (Array.isArray(models.availableModels)) {
        sess.availableModelIds = models.availableModels.map((m) => m && m.modelId).filter(Boolean);
      }
      if (models.currentModelId) sess.currentModelId = models.currentModelId;
    }
    if (result && Array.isArray(result.configOptions)) sess.configOptions = result.configOptions;
    return sess;
  }

  async newSession({ systemPromptAppend, mcpServers = [], modelId } = {}) {
    this.assertReady();
    const params = { cwd: this.cwd, mcpServers: Array.isArray(mcpServers) ? mcpServers : [] };
    const append = systemPromptAppend === undefined || systemPromptAppend === null ? '' : String(systemPromptAppend);
    if (append) params._meta = { antigravity: { systemPrompt: { append } } };
    const result = await this.request('session/new', params);
    const sessionId = result && result.sessionId;
    if (!sessionId || typeof sessionId !== 'string') {
      throw new AgyProtocolError('session/new 没给 sessionId', { code: 'AGY_BAD_RESPONSE', raw: { result: maskDeep(result) } });
    }
    const sess = this._registerSession(sessionId, result);
    this._log(`session/new ${shortId(sessionId)} 人设追加 ${append.length} 字，MCP ${params.mcpServers.length} 个，模型 ${sess.currentModelId}`);
    if (modelId && modelId !== sess.currentModelId) {
      try {
        await this._switchModel(sess, modelId);
      } catch (error) {
        error.sessionId = sessionId; // 会话已经建好了，调用方可以决定用不用
        error.availableModelIds = sess.availableModelIds.slice(); // 阶段 2：调用方要记住此刻能用哪些
        throw error;
      }
    }
    return { sessionId, currentModelId: sess.currentModelId, availableModelIds: sess.availableModelIds.slice() };
  }

  // 切模型：先 session/set_model {sessionId, modelId}（agy 1.5.10 真机验证可用）；
  // 对方回 -32601（没这个方法）再走 session/set_config_option {sessionId, configId, value}（退路，真机没走到过）。
  async _switchModel(sess, modelId) {
    if (sess.availableModelIds.length && !sess.availableModelIds.includes(modelId)) {
      throw new AgyProtocolError(`模型 ${modelId} 不在这个会话的可用列表里`, { code: 'AGY_MODEL_UNAVAILABLE' });
    }
    const from = sess.currentModelId;
    try {
      await this.request('session/set_model', { sessionId: sess.sessionId, modelId });
      sess.currentModelId = modelId;
      sess.modelSwitchMethod = 'session/set_model';
      this._log(`切模型 ${shortId(sess.sessionId)} ${from} → ${modelId}（session/set_model）`);
      return;
    } catch (error) {
      if (error.rpcCode !== -32601) throw error;
    }
    const plan = planConfigModelSwitch(sess.configOptions, modelId);
    if (!plan) {
      throw new AgyProtocolError(`对方不支持 session/set_model，configOptions 里也找不到 ${modelId} 的对应项`, {
        code: 'AGY_MODEL_SWITCH_UNSUPPORTED',
      });
    }
    const setOption = async (configId, value) => {
      const r = await this.request('session/set_config_option', { sessionId: sess.sessionId, configId, value });
      if (r && Array.isArray(r.configOptions)) sess.configOptions = r.configOptions;
    };
    await setOption(plan.model.configId, plan.model.value);
    if (plan.level) {
      const levelOpt = findConfigOption(sess.configOptions, 'thought_level');
      const levels = optionValues(levelOpt);
      if (!levelOpt || !levelOpt.id || (levels.length && !levels.includes(plan.level))) {
        throw new AgyProtocolError(`模型已切到 ${plan.model.value}，但档位 ${plan.level} 找不到对应项`, {
          code: 'AGY_MODEL_SWITCH_UNSUPPORTED',
        });
      }
      await setOption(levelOpt.id, plan.level);
    }
    sess.currentModelId = modelId;
    sess.modelSwitchMethod = 'session/set_config_option';
    this._log(`切模型 ${shortId(sess.sessionId)} ${from} → ${modelId}（session/set_config_option）`);
  }

  // 真机：resume 之后模型会退回默认（返回体带 models，和 session/new 同形），所以给了 modelId 就按同一套逻辑重切。
  async resumeSession(sessionId, { mcpServers = [], modelId } = {}) {
    this.assertReady();
    if (!sessionId || typeof sessionId !== 'string') {
      throw new AgyProtocolError('resumeSession 需要 sessionId', { code: 'AGY_BAD_INPUT' });
    }
    const result = await this.request('session/resume', {
      sessionId, cwd: this.cwd, mcpServers: Array.isArray(mcpServers) ? mcpServers : [],
    });
    const r = result || {};
    const sess = this._registerSession(sessionId, r);
    // 返回体没带当前模型时，不能沿用上一个进程记下的值（真机会回默认），记成未知
    if (!(r.models && r.models.currentModelId)) sess.currentModelId = null;
    this._log(`session/resume ${shortId(sessionId)} 模型 ${sess.currentModelId}`);
    if (modelId && modelId !== sess.currentModelId) {
      try {
        await this._switchModel(sess, modelId);
      } catch (error) {
        error.sessionId = sessionId;
        error.availableModelIds = sess.availableModelIds.slice();
        throw error;
      }
    }
    return { sessionId, currentModelId: sess.currentModelId || null, availableModelIds: sess.availableModelIds.slice() };
  }

  // 阶段 2：给活会话换模型（真机验过 session/set_model 对活会话立即生效、不用换窗）。
  // 会话必须已在当前进程上建或续接过；和当前一样就不发请求。返回 { sessionId, currentModelId, changed }。
  async setModel(sessionId, modelId) {
    this.assertReady();
    if (!modelId || typeof modelId !== 'string') {
      throw new AgyProtocolError('setModel 需要 modelId', { code: 'AGY_BAD_INPUT' });
    }
    const sess = this._sessions.get(sessionId);
    if (!sess || !sess.attached) {
      throw new AgyProtocolError(`会话 ${shortId(sessionId)} 没在当前进程上建或续接过`, { code: 'AGY_SESSION_NOT_ATTACHED' });
    }
    if (sess.currentModelId === modelId) return { sessionId, currentModelId: modelId, changed: false };
    try {
      await this._switchModel(sess, modelId);
    } catch (error) {
      error.availableModelIds = sess.availableModelIds.slice();
      throw error;
    }
    return { sessionId, currentModelId: sess.currentModelId, changed: true };
  }

  // 阶段 2：这个会话最近一次报上来的可用模型列表（session/new、session/resume 返回体里的 models.availableModels）；不认识的会话给 null
  availableModelIds(sessionId) {
    const sess = this._sessions.get(sessionId);
    return sess ? sess.availableModelIds.slice() : null;
  }

  // 客户端记录的该会话当前模型（set_model 成功、resume 返回体、config_option_update 都会更新它）；不认识的会话给 null
  currentModelId(sessionId) {
    const sess = this._sessions.get(sessionId);
    return sess ? sess.currentModelId : null;
  }

  lastUsage(sessionId) {
    const sess = this._sessions.get(sessionId);
    if (!sess) return null;
    return {
      used: sess.lastUsage ? sess.lastUsage.used : null,
      size: sess.lastUsage ? sess.lastUsage.size : null,
      at: sess.lastUsage ? sess.lastUsage.at : null,
      turnUsage: sess.lastTurnUsage,
      stopReason: sess.lastStopReason,
    };
  }
}

module.exports = { AgyAcpSessions, mergeToolCall };

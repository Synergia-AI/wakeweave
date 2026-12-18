// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { shortHash } = require('./agy-handoff-rounds.js');
const { isValidCursor } = require('./agy-handoff-cursor.js');

const STATE_SCHEMA_VERSION = 1;

// ── 状态文件 ─────────────────────────────────────────────────────────────

function defaultState() {
  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    owner: 'api',
    sessionId: null,
    cursor: null,
    lastDynamicHashes: {},
    lastContextUsed: null,
    dirty: false,
    dirtyReason: null,
    lastReseedAt: null,
    agyVersion: null,
    lastFallback: null,
    // 阶段 2：用户用 /model 选定的 agy 模型；null = 没选，用配置的 agyMain.modelId
    modelId: null,
    // 阶段 2：上一轮 agy 的草稿超时没被采用（窗没作废）；下一轮补课前加一句说明，送出后清掉
    abandonedDraft: null,
    // 阶段 3 三路开关：心跳、群聊各自走 api 还是 agy（CLI）。只有 owner（私聊）是 agy 时才生效；
    // 私聊切回 api 时这两格原样留着、只是不生效。
    heartbeatOwner: 'api',
    groupOwner: 'api',
    // 心跳那一拍在这扇窗里交过 JSON 账（{at, runId}）：下一轮私聊的提醒里说一句「那是记账格式」，送出后清掉
    heartbeatInWindow: null,
    // 群聊走 CLI：群聊批在这扇窗里回过群回复 JSON（{at, chatId}）：下一轮私聊提醒一句「那是群里的格式」，送出后清掉
    groupInWindow: null,
  };
}

// 模型名只认这种形状（gemini-4-argon-high、gemini-3.8-flash-low……）；别的读回来一律当没选
const MODEL_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;

// 只留认识的字段，类型不对的回默认值。owner 只认 'api' | 'agy'。
function normalizeState(raw) {
  const base = defaultState();
  if (!raw || typeof raw !== 'object') return base;
  const str = (value) => (typeof value === 'string' && value ? value : null);
  const lastFallback = raw.lastFallback && typeof raw.lastFallback === 'object'
    ? { at: str(raw.lastFallback.at), reason: str(raw.lastFallback.reason) }
    : null;
  const hashes = {};
  if (raw.lastDynamicHashes && typeof raw.lastDynamicHashes === 'object' && !Array.isArray(raw.lastDynamicHashes)) {
    for (const [key, value] of Object.entries(raw.lastDynamicHashes)) if (typeof value === 'string') hashes[key] = value;
  }
  const used = Number(raw.lastContextUsed);
  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    owner: raw.owner === 'agy' ? 'agy' : 'api',
    sessionId: str(raw.sessionId),
    cursor: isValidCursor(raw.cursor) ? raw.cursor : null,
    lastDynamicHashes: hashes,
    lastContextUsed: raw.lastContextUsed != null && Number.isFinite(used) && used >= 0 ? used : null,
    dirty: raw.dirty === true,
    dirtyReason: str(raw.dirtyReason),
    lastReseedAt: str(raw.lastReseedAt),
    agyVersion: str(raw.agyVersion),
    lastFallback,
    modelId: typeof raw.modelId === 'string' && MODEL_ID_RE.test(raw.modelId) ? raw.modelId : null,
    abandonedDraft: raw.abandonedDraft && typeof raw.abandonedDraft === 'object' && str(raw.abandonedDraft.at)
      ? { at: str(raw.abandonedDraft.at), reason: str(raw.abandonedDraft.reason),
        ...(raw.abandonedDraft.lane === 'heartbeat' || raw.abandonedDraft.lane === 'group' ? { lane: raw.abandonedDraft.lane } : {}) }
      : null,
    heartbeatOwner: raw.heartbeatOwner === 'agy' ? 'agy' : 'api',
    groupOwner: raw.groupOwner === 'agy' ? 'agy' : 'api',
    heartbeatInWindow: raw.heartbeatInWindow && typeof raw.heartbeatInWindow === 'object' && str(raw.heartbeatInWindow.at)
      ? { at: str(raw.heartbeatInWindow.at), runId: str(raw.heartbeatInWindow.runId) }
      : null,
    groupInWindow: raw.groupInWindow && typeof raw.groupInWindow === 'object' && str(raw.groupInWindow.at)
      ? { at: str(raw.groupInWindow.at), chatId: str(raw.groupInWindow.chatId) }
      : null,
  };
}

/**
 * 读状态文件。永不抛：不存在 / 损坏 / 结构不对都返回安全默认值（owner:'api'）。
 * 返回的对象额外带 loadStatus（'ok'|'missing'|'corrupt'|'invalid'|'error'）和 loadError，
 * saveState 会把这两个字段丢掉。损坏的原文件按内容指纹另存一份 .corrupt-<hash> 备查。
 */
function loadState(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    const state = defaultState();
    state.loadStatus = error?.code === 'ENOENT' ? 'missing' : 'error';
    state.loadError = error?.code === 'ENOENT' ? null : String(error?.message || error);
    return state;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    try {
      const backup = `${file}.corrupt-${shortHash(text).slice(0, 12)}`;
      if (!fs.existsSync(backup)) {
        fs.writeFileSync(backup, text, { encoding: 'utf8', mode: 0o600 });
      }
    } catch (_) { /* 备份失败不影响降级 */ }
    const state = defaultState();
    state.loadStatus = 'corrupt';
    state.loadError = String(error?.message || error);
    return state;
  }
  if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== STATE_SCHEMA_VERSION) {
    const state = defaultState();
    state.loadStatus = 'invalid';
    state.loadError = `schemaVersion=${parsed?.schemaVersion}`;
    return state;
  }
  const state = normalizeState(parsed);
  state.loadStatus = 'ok';
  state.loadError = null;
  if (parsed.cursor != null && state.cursor === null) state.loadError = 'cursor-invalid-dropped';
  return state;
}

// 与 conversation-history.js:75 fsyncDirectoryFor 同写法。
function fsyncDirectory(filePath) {
  try {
    const fd = fs.openSync(path.dirname(filePath), 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch (_) { /* 某些平台不允许 fsync directory */ }
}

/**
 * 原子写状态文件：临时文件 + fsync + rename + fsync 目录，权限 0600。
 * 写法参照 conversation-history.js:192 writeJsonAtomic。临时文件名带 pid+时间+随机数，
 * 并发写互不覆盖临时文件，最终文件总是某一次完整的写入（后 rename 者胜）。
 * 返回 { ok, error, droppedCursor }，不抛。传进来的游标结构不对会被丢成 null（下一轮会换窗），droppedCursor 为真。
 */
function saveState(file, state) {
  const value = normalizeState(state);
  const droppedCursor = Boolean(state && state.cursor != null && value.cursor === null);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(value)}\n`, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
    fsyncDirectory(file);
    return { ok: true, error: null, droppedCursor };
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    return { ok: false, error: String(error?.message || error), droppedCursor };
  }
}

module.exports = { loadState, saveState, defaultState, STATE_SCHEMA_VERSION, MODEL_ID_RE };

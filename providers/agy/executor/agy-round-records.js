// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

/*
 * agy-round-records.js —— 每一轮留一条机器可读的记录（.agy-rounds.jsonl）和思考留存（.agy-thoughts.jsonl）
 * （从 agy-main-executor.js 拆出，行为不变）
 *
 * firstDraftWithRecord(ex, input)：firstDraft 的外层——开一条记录、交给执行器 _firstDraftInner 填结果、写记录、记车道最近一次结局。
 *   收执行器实例，因为记录要等 afterCommit 拿到 roundKey 再写，挂在执行器的 pending 上。
 * newRoundRecord / writeRoundRecord / appendSidecar：纯数据和只追加的文件写入；两个旁路文件写失败只记日志，不影响出字。
 * 状态：最近一轮的记录（lastRound）、两个旁路文件的路径归执行器持有（describe 要读）。
 */

const fs = require('node:fs');
const path = require('node:path');
const handoff = require('../handoff/agy-handoff.js');
const { heartbeatRuntime } = require('../../../core/turn/heartbeat-context.js');
const { sha256, ADOPTED_OUTCOMES } = require('./agy-main-config.js');
const { laneOf, heartbeatKind, ownerScopeEntry } = require('./agy-lanes.js');
const { countImageParts } = require('./agy-turn-images.js');
const { roundEvent } = require('../switch-journal/event.js');

// 阶段 2 两个旁路文件（与状态文件同目录）：只追加，不轮转、不清理、不截断，不进历史、不进上下文
const THOUGHTS_FILE_NAME = '.agy-thoughts.jsonl';
const ROUNDS_FILE_NAME = '.agy-rounds.jsonl';
const SIDECAR_VERSION = 1;

/**
 * 阶段 2：外层只管「每一轮留一条机器可读的记录」（.agy-rounds.jsonl）和思考留存（.agy-thoughts.jsonl），
 * 真正的分派逻辑在 _firstDraftInner，它往 rec 里填结果。两个旁路文件写失败只记日志，不影响出字。
 */
async function firstDraftWithRecord(ex, input) {
  ex._flushUncommittedRecord();
  const rec = newRoundRecordFor(ex, input);
  const lane = laneOf(input);
  const noteLane = () => {
    if (lane === 'dm' || !ex.lanes[lane] || !rec.tracked) return;
    ex.lanes[lane].last = { at: new Date(ex.now()).toISOString(), outcome: rec.outcome || 'api-ineligible', reason: rec.reason || null };
  };
  let result;
  try {
    result = await ex._firstDraftInner(input, rec);
  } catch (error) {
    if (rec.tracked) {
      // 已经定了结局的（例如 agy 执行过工具、API 续写又失败）保留原结局；否则就是被停机或让位打断
      if (!rec.outcome || ADOPTED_OUTCOMES.has(rec.outcome)) rec.outcome = 'interrupted';
      rec.reason = rec.reason || error?.stopReason || error?.code || 'error';
      rec.error = diagnosticError(error);
      ex._writeRoundRecord(rec);
    }
    try { noteLane(); } catch (_) { /* 观察面 */ }
    throw error;
  }
  if (rec.tracked) {
    if (result && result.agyTurn && ex.pending && ex.pending.token === result.agyTurn) {
      // 一稿过：等 afterCommit 写完历史、拿到 roundKey 再写；没等到（ask() 后半段出错）的下一轮开头补写 committed:false
      ex.pending.record = rec;
    } else {
      if (result && !rec.outcome) rec.outcome = 'agy-tools-api-continue';
      if (!rec.outcome) rec.outcome = 'api-ineligible';
      ex._writeRoundRecord(rec);
    }
  }
  noteLane();
  return result;
}

/** 用执行器此刻的状态开一条记录。 */
function newRoundRecordFor(ex, input) {
  return newRoundRecord(input, {
    stopped: ex.stopped,
    state: ex.state,
    isOwner: (senderId) => ex._isOwner(senderId),
    now: () => ex.now(),
    modelId: () => ex._modelId(),
    account: () => (ex.accounts ? ex.accounts.activeId() : undefined),
  });
}

function newRoundRecord(input, { stopped, state, isOwner, now, modelId, account }) {
  const entry = ownerScopeEntry(input, isOwner);
  const userText = String(input?.userTextForHistory ?? (input?.parts || []).filter((p) => p && p.type === 'text').map((p) => p.text).join('\n'));
  const hb = entry === 'heartbeat' ? heartbeatRuntime(input?.context) : null;
  const acct = typeof account === 'function' ? account() : undefined; // 号池开着才有：这一轮开始时现役的号（没记着是 null）
  return {
    // owner 是 api 时每一轮本来就是 API，看历史里的 outputRoutes 就够，不记；停机中也不记。
    // 心跳拍只在心跳车道选了 agy 时记（关着时行为和以前一样，一行都不多）
    tracked: Boolean(entry) && !stopped && state.owner === 'agy'
      && (entry !== 'heartbeat' || state.heartbeatOwner === 'agy')
      && (entry !== 'group' || state.groupOwner === 'agy'),
    entry,
    ...(hb ? { runId: String(hb.runId || ''), kind: heartbeatKind(hb) } : {}),
    ...(entry === 'group' ? {
      chatId: String(input?.context?.chatId || '') || null,
      chatTitle: String(input?.context?.chatTitle || '') || null,
      messageCount: Array.isArray(input?.context?.semanticMessages) ? input.context.semanticMessages.length : null,
    } : {}),
    causalKey: handoff.causalKeyOf(input?.context?.causalIds),
    userSha256: sha256(userText).slice(0, 16),
    // 这一轮带了几张图（走 API 的也照实记）；心跳没有图，记 0
    images: entry === 'heartbeat' ? 0 : countImageParts(input?.parts),
    createdAt: now(),
    startedAt: null,
    turnId: null,
    roundKey: null,
    outcome: null,
    reason: null,
    model: modelId(),
    ...(acct !== undefined ? { account: acct } : {}),
    elapsedMs: null,
    tools: { agy: [], engine: [] },
    catchUpRounds: null,
    window: null,
    sessionId: null,
    stopReason: null,
    committed: null,
    thought: '',
    thoughtSent: false,
    redraws: [],
    written: false,
  };
}

function appendSidecar(log, file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, `${JSON.stringify(value)}\n`, { encoding: 'utf8', mode: 0o600 });
    return true;
  } catch (error) {
    log(`旁路文件 ${path.basename(file)} 写入失败（不影响出字）：${diagnosticError(error)}`);
    return false;
  }
}

function writeRoundRecord(rec, { now, state, lastContextSize, roundsFile, thoughtsFile, log, setLastRound }) {
  if (!rec || rec.written) return;
  rec.written = true;
  const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
  const at = now();
  const window = rec.window || { used: state.lastContextUsed ?? null, size: lastContextSize ?? null };
  const line = {
    v: SIDECAR_VERSION,
    turnId: rec.turnId,
    roundKey: rec.roundKey,
    causalKey: rec.causalKey,
    userSha256: rec.userSha256,
    at: iso(at),
    startedAt: iso(rec.startedAt),
    entry: rec.entry,
    ...(rec.entry === 'heartbeat' ? { runId: rec.runId || null, kind: rec.kind || null } : {}),
    ...(rec.entry === 'group' ? { chatId: rec.chatId || null, messageCount: rec.messageCount ?? null } : {}),
    outcome: rec.outcome || 'api-ineligible',
    reason: rec.reason || null,
    images: rec.images || 0,
    model: rec.model,
    ...(rec.account !== undefined ? { account: rec.account } : {}),
    elapsedMs: rec.elapsedMs !== null ? rec.elapsedMs : (rec.startedAt !== null ? at - rec.startedAt : null),
    tools: { agy: rec.tools.agy.slice(), engine: rec.tools.engine.slice() },
    catchUpRounds: rec.catchUpRounds,
    window: { used: window.used ?? null, size: window.size ?? null },
    sessionId: rec.sessionId,
    stopReason: rec.stopReason,
    committed: ADOPTED_OUTCOMES.has(rec.outcome) ? Boolean(rec.committed) : null,
    // 阶段 2：agy 正文里剥掉的「⚠ API error (attempt N)」行数（它自己对上游的重试）；没有就是 0
    providerRetries: rec.providerRetries || 0,
    ...(rec.providerRetryNotes ? { providerRetryNotes: rec.providerRetryNotes.slice() } : {}),
    toolTimeoutTier: Boolean(rec.toolTimeoutTier),
    ...(rec.rewindFailed ? { rewindFailed: rec.rewindFailed } : {}),
    ...(rec.error ? { error: rec.error } : {}),
    // 阶段 3 第一段：这一轮被拒、撤回重抽过的每一稿（用户定了被拒稿全文要留）
    ...(Array.isArray(rec.redraws) && rec.redraws.length ? {
      redraws: rec.redraws.map((d) => ({
        attempt: d.attempt,
        at: iso(d.at),
        textSha256: sha256(d.text),
        textChars: d.text.length,
        text: d.text,
        contextUsed: d.contextUsed,
      })),
    } : {}),
  };
  setLastRound(line);
  appendSidecar(log, roundsFile, line);
  // 被拒那几稿的思考各留一条（没被采用）
  if (rec.turnId && Array.isArray(rec.redraws)) {
    for (const d of rec.redraws) {
      appendSidecar(log, thoughtsFile, {
        v: SIDECAR_VERSION,
        turnId: rec.turnId,
        roundKey: rec.roundKey,
        causalKey: rec.causalKey,
        at: iso(d.at),
        startedAt: line.startedAt,
        entry: rec.entry,
        model: rec.model,
        adopted: false,
        outcome: 'agy-refused',
        redrawAttempt: d.attempt,
        thought: d.thought,
        thoughtChars: d.thought.length,
      });
    }
  }
  // 每一稿都被拒、都已经在上面各留了一条的轮（agy-refused-api）：rec.thought 已清空，不再补一条空的
  const allInRedraws = line.outcome === 'agy-refused-api' && Array.isArray(rec.redraws) && rec.redraws.length && !rec.thought;
  if (rec.thoughtSent && rec.turnId && !allInRedraws) {
    appendSidecar(log, thoughtsFile, {
      v: SIDECAR_VERSION,
      turnId: rec.turnId,
      roundKey: rec.roundKey,
      causalKey: rec.causalKey,
      at: line.at,
      startedAt: line.startedAt,
      entry: rec.entry,
      model: rec.model,
      adopted: ADOPTED_OUTCOMES.has(line.outcome),
      outcome: line.outcome,
      ...(Array.isArray(rec.redraws) && rec.redraws.length ? { redrawAttempt: rec.redraws.length } : {}),
      thought: rec.thought,
      thoughtChars: rec.thought.length,
    });
  }
}

/** 用执行器此刻的状态写一条记录（最近一轮的记录写回执行器的 lastRound）。 */
function writeRoundRecordFor(ex, rec) {
  writeRoundRecord(rec, {
    now: () => ex.now(),
    state: ex.state,
    lastContextSize: ex.lastContextSize,
    roundsFile: ex.roundsFile,
    thoughtsFile: ex.thoughtsFile,
    log: (message) => ex.log(message),
    setLastRound: (line) => {
      ex.lastRound = line;
      if (ex.switchJournal) {
        const event = roundEvent(line);
        if (event) ex.switchJournal.record(event);
      }
    },
  });
}

// 实况与上面的归档共用轮号，不经过历史、终端事件或投递队列。格式见 docs/agy-live-screen.md。
const SCREEN_NAME = '.agy-live-screen.json';
const SCREEN_UNITS = 8192;
const screens = new Map();

// 固定字节环，不让短切片拖住整块上游字符串，也不在每个字到达时复制整个尾部。
class ScreenTail {
  constructor() {
    this.bytes = Buffer.alloc(SCREEN_UNITS * 2);
    this.total = 0;
  }

  add(piece) {
    if (typeof piece !== 'string') return;
    const start = Math.max(0, piece.length - SCREEN_UNITS);
    for (let i = start; i < piece.length; i++) {
      this.bytes.writeUInt16LE(piece.charCodeAt(i), ((this.total + i) % SCREEN_UNITS) * 2);
    }
    this.total += piece.length;
  }

  value() {
    const offset = (this.total % SCREEN_UNITS) * 2;
    const head = this.total >= SCREEN_UNITS ? this.bytes.toString('utf16le', offset) : '';
    const text = head + this.bytes.toString('utf16le', 0, offset);
    return text.replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '').toWellFormed();
  }
}

function screenDraft() {
  const text = new ScreenTail();
  const thought = new ScreenTail();
  const tools = new Map();
  let clipped = false;
  const field = (s, limit) => {
    if (typeof s !== 'string') return null;
    if (s.length > limit) clipped = true;
    return Buffer.from(s.slice(0, limit)).toString();
  };
  function tool(call) {
    if (!call || typeof call.toolCallId !== 'string' || !call.toolCallId || call.toolCallId.length > 256) {
      clipped = true;
      return;
    }
    const key = field(call.toolCallId, 256);
    tools.delete(key);
    tools.set(key, { name: field(call.name, 96), kind: field(call.kind, 32), status: field(call.status, 32) });
    if (tools.size > 24) {
      tools.delete(tools.keys().next().value);
      clipped = true;
    }
  }
  return {
    text, thought, tool,
    snapshot: () => ({
      text: text.value(), thought: thought.value(), tools: [...tools.values()],
      truncated: { text: text.total > SCREEN_UNITS, thought: thought.total > SCREEN_UNITS, tools: clipped },
    }),
  };
}

function warnOnce(log) {
  let warned = false;
  return () => {
    if (warned) return;
    warned = true;
    log(`观察口 ${SCREEN_NAME} 读写失败（不影响出字）`);
  };
}

// 同一部署目录由一个引擎持有。进程内同路径至多一个写入者、一个待写快照。
async function drainScreen(file, slot) {
  const temp = file + '.tmp';
  while (slot.pending) {
    const { frame, warn, retried } = slot.pending;
    slot.pending = null;
    let created = false;
    try {
      const handle = await fs.promises.open(temp, 'wx', 0o600);
      created = true;
      try {
        await handle.writeFile(JSON.stringify(frame) + '\n');
      } finally {
        await handle.close();
      }
      await fs.promises.rename(temp, file);
    } catch {
      warn();
      if (created) await fs.promises.unlink(temp).catch(warn);
      // 终帧没有下一次定时刷新。只补一次，绝不排在更新的帧后面。
      if (frame.status !== 'running' && !retried && !slot.pending) {
        slot.pending = { frame, warn, retried: true };
      }
    }
  }
  slot.writing = null;
  if (!slot.owner) screens.delete(file);
}

function publish(file, slot, frame, warn) {
  slot.pending = { frame, warn };
  if (!slot.writing) slot.writing = drainScreen(file, slot);
}

// 重启只对本版进行中快照补记中断。读取有上限，不把旧内容放入新轮。
function recoverScreen(file, log) {
  if (screens.has(file)) return;
  const warn = warnOnce(log);
  try {
    const temp = file + '.tmp';
    if (fs.lstatSync(temp, { throwIfNoEntry: false })?.isFile()) fs.unlinkSync(temp);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 131072) return;
    const old = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (old?.v !== 1 || old.status !== 'running') return;
    const at = new Date().toISOString();
    const slot = {};
    screens.set(file, slot);
    publish(file, slot, { ...old, status: 'interrupted', updatedAt: at, endedAt: at, expiresAt: null }, warn);
  } catch {
    warn();
  }
}

// 归档可能通过部署目录的另一个名字写入。即使文件尚未创建，也要先对齐父目录。
function screenPathConflict(file, occupied) {
  function physicalName(value) {
    const absolute = path.resolve(value);
    try { return path.join(fs.realpathSync(path.dirname(absolute)), path.basename(absolute)); }
    catch (error) {
      if (error.code === 'ENOENT') return absolute;
      throw error;
    }
  }
  const main = physicalName(file);
  const reserved = new Set([main, main + '.tmp']);
  for (const value of occupied) {
    if (typeof value !== 'string') continue;
    const name = physicalName(value);
    if (reserved.has(name)) return true;
    if (fs.lstatSync(name, { throwIfNoEntry: false })?.isSymbolicLink()
        && reserved.has(fs.realpathSync(name))) return true;
  }
  return false;
}

function openLiveScreen(dir, log, occupied = []) {
  const file = path.resolve(dir, SCREEN_NAME);
  const disabled = { start: () => null, drain: () => Promise.resolve() };
  try {
    if (screenPathConflict(file, occupied)) {
      log(`观察口 ${SCREEN_NAME} 与现有文件路径冲突，本进程不写屏幕`);
      return disabled;
    }
  } catch {
    log(`观察口 ${SCREEN_NAME} 无法核对路径，本进程不写屏幕`);
    return disabled;
  }
  recoverScreen(file, log);
  let latest = 0;
  function start({ turnId, turnNo, entry, startedAt, signals }) {
    // 较早的一轮可能刚从等待换窗中醒来。
    if (turnNo <= latest) return null;
    latest = turnNo;
    const slot = screens.get(file) || {};
    screens.set(file, slot);
    slot.owner?.release();
    const warn = warnOnce(log);
    let draft = screenDraft();
    let attempt = 0;
    const listeners = signals.filter(signal => signal instanceof AbortSignal);
    const stop = () => finish('stopped');
    const timer = setInterval(() => emit('running'), 1500);
    timer.unref();
    const owner = { release };
    slot.owner = owner;

    function release() {
      clearInterval(timer);
      for (const signal of listeners) signal.removeEventListener('abort', stop);
      slot.owner = null;
      draft = null;
    }

    function emit(status) {
      if (slot.owner !== owner) return;
      try {
        const now = Date.now();
        const updatedAt = new Date(now).toISOString();
        const running = status === 'running';
        publish(file, slot, {
          v: 1, turnId, entry, attempt, status, startedAt: new Date(startedAt).toISOString(), updatedAt,
          endedAt: running ? null : updatedAt,
          expiresAt: running ? new Date(now + 10000).toISOString() : null,
          ...draft.snapshot(),
        }, warn);
      } catch {
        warn();
      }
    }

    function finish(status) {
      if (slot.owner !== owner) return;
      emit(status);
      release();
    }

    function nextAttempt() {
      if (slot.owner !== owner) return null;
      if (attempt) draft = screenDraft();
      const number = ++attempt;
      return {
        onChunk(piece) { if (attempt === number) draft?.text.add(piece); },
        onThought(piece) { if (attempt === number) draft?.thought.add(piece); },
        onToolCall(call) { if (attempt === number) draft?.tool(call); },
      };
    }

    for (const signal of listeners) signal.addEventListener('abort', stop, { once: true });
    if (listeners.some(signal => signal.aborted)) stop();
    else emit('running');
    return { nextAttempt, finish };
  }
  return { start, drain: () => screens.get(file)?.writing || Promise.resolve() };
}

module.exports = {
  openLiveScreen,
  THOUGHTS_FILE_NAME,
  ROUNDS_FILE_NAME,
  SIDECAR_VERSION,
  firstDraftWithRecord,
  newRoundRecord,
  appendSidecar,
  writeRoundRecord,
  writeRoundRecordFor,
};

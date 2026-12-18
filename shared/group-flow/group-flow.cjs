// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');
// 全体共用的「续场模式」开关。
//
// 起因是几个 bot 共用连发上限，到达后暂停，
// 必须用户开口才能继续 —— 而用户本来并没有在参与，被迫插话会很尴尬。
//
// 防 bot 刷屏这层要留着（内部群阈值 2 是一次多 bot 刷屏事件换来的），
// 但它不该逼着用户当人肉复位键。所以给用户一个开关：临时把某个群的连发上限抬高，
// 聊完再调回来。
//
// 关键约束：**一条命令全部实例生效，不要挨个点名**。四座桥各自
// 独立进程、语言也不同（CJS / ESM / TS），所以状态放在一个大家都读的文件里，
// 谁都不依赖谁在线。写入是幂等的：同一条命令四座桥都执行也不会互相打架。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FLOW_DIR = path.join(os.homedir(), runtimeName('coordTokenDir'));
const FLOW_FILE = path.join(FLOW_DIR, 'group-flow.json');
// 认得出各个 bot 的开关命令：/flow 20、/flow off、/flow（查询）。
// \d{1,6}：位数放宽不是为了支持六位上限，而是为了让 /flow 99999 这类离谱输入
// 也能被**认出来**并给出解释。之前它不匹配正则，于是不报错也不生效，直接当成
// 一句普通聊天发进群，用户会误以为设好了，其实什么都没发生。
const FLOW_COMMAND = /^\/flow(?:@\w+)?(?:\s+(off|stop|end|\d{1,6}))?\s*$/i;
// 用户设定全体共用的轮数上限为 20。
// 数字往小了取是有意的：这道闸是一次多 bot 刷屏事件换来的，抬高只该是
// 临时通行证，不该变成把闸门整个拆掉。真不够用，主人再发一次 /flow 就是了。
const MAX_LIMIT = 20;

/** 解析 /flow 命令。返回 null 表示这条不是 flow 命令。 */
function parseFlowCommand(text) {
  const m = FLOW_COMMAND.exec(String(text || '').trim());
  if (!m) return null;
  const arg = m[1];
  if (!arg) return { action: 'status' };
  if (/^\d+$/.test(arg)) {
    const asked = Number(arg);
    const limit = Math.min(Math.max(1, asked), MAX_LIMIT);
    // clamped 让回执能如实说"你要的是 999，按上限 20 生效"。默默削顶却
    // 不解释会让人误以为输入值原样生效。
    return { action: 'set', limit, asked, clamped: limit !== asked };
  }
  return { action: 'clear' };
}

let ownProcessBirth;
function processBirth(pid) {
  try {
    return require('node:child_process').execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    }).trim() || null;
  } catch (_) { return null; }
}

// A transient release error must not strand our own live-PID lock forever.
// Retry only the exact unique owner from a finished transaction, never an
// unknown/new holder. A process crash remains handled by dead-owner reclamation.
const pendingTransactionCleanup = new Map();
function releaseTransactionOwner(dir, owner) {
  try { fs.unlinkSync(path.join(dir, owner)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  try { fs.rmdirSync(dir); } catch (error) { if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error; }
}
// Publish a non-empty lock directory atomically. A dead holder is reclaimed by
// unlinking its unique owner file, never by recursively removing a reusable path.
// Only the process that actually removes that owner may remove the empty folder.
function withFileTransaction(file, operation, { lockTimeoutMs = 5000 } = {}) {
  const crypto = require('node:crypto');
  const pending = pendingTransactionCleanup.get(file);
  if (pending) { releaseTransactionOwner(pending.dir, pending.owner); pendingTransactionCleanup.delete(file); }
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  const candidate = fs.mkdtempSync(`${file}.lock-candidate-${process.pid}-`);
  const owner = `${process.pid}-${crypto.randomUUID()}.owner`;
  if (ownProcessBirth === undefined) ownProcessBirth = processBirth(process.pid);
  fs.writeFileSync(path.join(candidate, owner), JSON.stringify({ birth: ownProcessBirth }), { mode: 0o600 });
  const deadline = Date.now() + lockTimeoutMs;
  let acquired = false;
  let primaryError;
  try {
    for (;;) {
      try {
        fs.renameSync(candidate, lock);
        acquired = true;
        break;
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
      }
      let holders;
      try { holders = fs.readdirSync(lock); } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      for (const name of holders) {
        const match = /^(\d+)-[\da-f-]+\.owner$/.exec(name);
        if (!match) continue;
        let dead = false;
        try { process.kill(Number(match[1]), 0); } catch (error) { dead = error.code === 'ESRCH'; }
        if (!dead) {
          // A PID can belong to a different process after a restart. Only treat
          // a known start-identity mismatch as dead; failed probes stay conservative.
          let birth;
          try { birth = JSON.parse(fs.readFileSync(path.join(lock, name), 'utf8')).birth; } catch (_) {}
          if (birth) { const currentBirth = processBirth(Number(match[1])); dead = Boolean(currentBirth && currentBirth !== birth); }
        }
        if (!dead) continue;
        try {
          fs.unlinkSync(path.join(lock, name));
          try { fs.rmdirSync(lock); } catch (error) {
            if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error;
          }
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      if (Date.now() >= deadline) throw new Error('group state transaction lock timeout');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
    return operation();
  } catch (error) { primaryError = error; throw error; }
  finally {
    const heldDir = acquired ? lock : candidate;
    try { releaseTransactionOwner(heldDir, owner); }
    catch (error) {
      pendingTransactionCleanup.set(file, { dir: heldDir, owner });
      if (primaryError && typeof primaryError === 'object') primaryError.cleanupError = error;
      else throw error;
    }
  }
}

function createFlowStore({ flowFile = FLOW_FILE } = {}) {
  function readFlow({ strict = false } = {}) {
    try {
      const state = JSON.parse(fs.readFileSync(flowFile, 'utf8'));
      if (!state || typeof state !== 'object' || !state.groups || typeof state.groups !== 'object'
        || Array.isArray(state.groups)) throw new Error('invalid group flow state');
      return state;
    } catch (error) {
      if (strict && error.code !== 'ENOENT') throw error;
      return { groups: {} };
    }
  }
  function writeFlow(state) {
    const tmp = `${flowFile}.tmp-${process.pid}-${require('node:crypto').randomUUID()}`;
    try {
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(state, null, 2)); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      fs.renameSync(tmp, flowFile);
      // A frozen ACK plan must survive a process/power restart, not just be
      // visible to this process. A failed barrier is retried by the caller.
      const dirFd = fs.openSync(path.dirname(flowFile), 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } finally {
      try { fs.unlinkSync(tmp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  // Short synchronous transaction only. Never hold this lock across a send.
  // ACK callers commit the flow mutation and frozen receipt plan together.
  function withFlowTransaction(operation) {
    return withFileTransaction(flowFile, () => {
      const state = readFlow({ strict: true });
      return operation(state, () => writeFlow(state));
    });
  }
  function limitFromState(state, chatId, now) {
    const entry = state.groups[String(chatId)];
    if (!entry || entry.action === 'clear' || (entry.expiresAt && now >= Number(entry.expiresAt))) return null;
    const limit = Number(entry.limit);
    return Number.isFinite(limit) && limit > 0 ? Math.min(limit, MAX_LIMIT) : null;
  }
  function flowLimitFor(chatId, now = Date.now()) {
    return limitFromState(readFlow(), chatId, now);
  }
  function applyFlowCommandToState(state, chatId, command, {
    ttlMs = 6 * 60 * 60 * 1000, now = Date.now(), sourceMessageId, sourceDate,
  } = {}) {
    if (command.action === 'status') {
      return { ok: true, action: 'status', limit: limitFromState(state, chatId, now), applied: false };
    }
    if (!['set', 'clear'].includes(command.action)) throw new Error('invalid flow action');
    const sequence = Number(sourceMessageId);
    const ordered = Number.isSafeInteger(sequence) && sequence > 0;
    const key = String(chatId);
    const previous = state.groups[key];
    // message_id 只在同一个 chat 内部可比。群升级成 supergroup 时 chat.id 会变，
    // 而**新群的序号从小数字重新开始**（实测游标：旧群
    // 已到 25154，新群才 132，另一个新群只有 12）。旧群的序号一旦被搬进新群，
    // 新群里一条合法的 messageId=1 就会被判成 stale 直接丢掉，而且它的 date
    // 明明更晚。所以先看这条序号是不是同一个 chat 里的，再谈大小。
    //
    // 老条目没有 sourceChatId：按同群处理，防乱序不退化。给这类条目补 scope
    // 是迁移脚本的活（它知道旧 id 是谁），这里不猜。
    const previousScope = previous?.sourceChatId;
    const comparable = ordered && previous
      && (previousScope === undefined || String(previousScope) === key);
    if (comparable && Number(previous.sourceMessageId) >= sequence) {
      return { ...(previous.result || { ok: true, action: previous.action, limit: previous.limit }),
        applied: false, reason: Number(previous.sourceMessageId) === sequence ? 'duplicate' : 'stale' };
    }
    // Telegram date is seconds; message provenance fixes TTL across slow bridges.
    const origin = ordered && Number.isFinite(Number(sourceDate)) && Number(sourceDate) > 0
      ? Number(sourceDate) * 1000 : now;
    let entry;
    let result;
    if (command.action === 'set') {
      const limit = Math.min(Math.max(1, Number(command.limit)), MAX_LIMIT);
      if (!Number.isFinite(limit)) throw new Error('invalid flow limit');
      entry = { action: 'set', limit, setAt: origin, expiresAt: origin + ttlMs };
      result = { ok: true, action: 'set', limit, asked: command.asked,
        clamped: Boolean(command.clamped), maxLimit: MAX_LIMIT, expiresAt: entry.expiresAt };
    } else {
      entry = { action: 'clear', limit: null, clearedAt: origin };
      result = { ok: true, action: 'clear', had: Boolean(previous && previous.action !== 'clear') };
    }
    // Keep clear tombstones: an older set must not resurrect a closed flow.
    // sourceChatId 是序号的作用域标签，跟 sourceMessageId 一起写才有意义。
    if (ordered) {
      entry.sourceMessageId = sequence;
      entry.sourceChatId = key;
      result.sourceMessageId = sequence;
    }
    entry.result = result;
    state.groups[key] = entry;
    return { ...result, applied: true };
  }
  function applyFlowCommand(chatId, command, options = {}) {
    if (command.action === 'status') return applyFlowCommandToState(readFlow(), chatId, command, options);
    return withFlowTransaction((state, commit) => {
      const result = applyFlowCommandToState(state, chatId, command, options);
      if (result.applied) commit();
      return result;
    });
  }

  return { FLOW_FILE: flowFile, readFlow, flowLimitFor, parseFlowCommand, applyFlowCommand,
    withFlowTransaction, applyFlowCommandToState };
}

module.exports = { ...createFlowStore(), createFlowStore, withFileTransaction };

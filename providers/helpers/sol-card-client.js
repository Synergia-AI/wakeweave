// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

// 写卡客户端向独立 runner 的请求目录投递任务，并在结果目录等候回包。
// runner 在隔离环境中调用写手，客户端只负责交换请求和结果。
// 详细版日卡使用高推理档，简要版不额外开启推理。

const { requireDeploySection } = require('../../core/contracts/deploy-profile.js');
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { runMemoryModelIO } = require('../../core/transport/memory-model-stop.js');
const { runCardWriter } = require('../../core/transport/card-writer-resume.js');
const { temporaryRelayRequest, prepareRelayRequest, syncRelayDirectory } = require('./relay-request-files.js');
const { relayTicket, retiredRelayState, retireRelayRequest, publishSettlementReply, replyStillMatches } = require('./relay-reply-files.js');

const ROLE_LABEL = { system: '编纂要求', user: '本次材料', assistant: '上一稿' };
const RETRYABLE_REPLY_READ = new Set([
  'EIO', 'EACCES', 'EPERM', 'EAGAIN', 'EINTR', 'ESTALE', 'EBUSY', 'ETIMEDOUT', 'EMFILE', 'ENFILE',
]);

function flattenMessages(messages) {
  return (messages || [])
    .map((message) => `【${ROLE_LABEL[message.role] || message.role}】\n${String(message.content || '')}`)
    .join('\n\n');
}

// 同一套投递协议也给部署环境上的 Opus 中转用（writerName='Opus'）。中转在 baseDir/heartbeat
// 里写毫秒时间戳；给了 heartbeatMaxAgeMs 就在投递前、等待中都看心跳——Mac 关机/睡着/断网时立刻放弃，
// 由调用方退回 DeepSeek，不干等四十五分钟把折叠队列堵住。
function heartbeatAgeMs(baseDir, now = Date.now()) {
  try { return now - Number(fs.readFileSync(path.join(baseDir, 'heartbeat'), 'utf8').trim()); } catch (_) { return Infinity; }
}

function sleepForPoll(ms, signal) {
  return delay(ms, undefined, { signal });
}

function readReply(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) throw Object.assign(new Error('回包路径须为普通文件'), {
      code: stat.isDirectory() ? 'EISDIR' : 'INVALID_RELAY_REPLY_FILE',
    });
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    // EIO、EACCES、EAGAIN、EINTR、ESTALE 等读错都可能在下一次查询恢复。
    if (error.code === 'ENOENT' || RETRYABLE_REPLY_READ.has(error.code)) return undefined;
    throw error;
  }
}

function expireLateReplies(directory, requestDir) {
  // 这边超时放弃后，中转可能还在写，晚到的回执没人领，一直留在 responses 里。顺手清两小时前的。
  let names;
  try { names = fs.readdirSync(directory); }
  catch (_) { return; /* 目录读不了不影响投递 */ }
  const cutoff = Date.now() - 2 * 3600_000;
  for (const name of names) {
    if (!/^[a-f0-9]{32}\.json$/.test(name)) continue;
    const file = path.join(directory, name);
    try {
      const stat = fs.lstatSync(file);
      if (stat.isFile() && stat.mtimeMs < cutoff && !fs.existsSync(file + '.ready') && !fs.existsSync(file + '.retain')
        && !fs.existsSync(path.join(requestDir, name))) fs.unlinkSync(file);
    } catch (_) { /* 单个旧件已消失或无法清理，继续扫描。 */ }
  }
}

async function pollReply(file, { timeoutMs, pollMs, signal, sleep, onWait }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const reply = readReply(file);
    if (reply !== undefined) return reply;
    onWait?.();
    const remaining = deadline - Date.now();
    if (remaining > 0) await sleep(Math.min(pollMs, remaining), signal);
  }
  signal?.throwIfAborted();
  return undefined;
}

async function recoverRelayRequest(state, { retiredWait = false, log } = {}) {
  if (!state.relayDir) return state;
  const ticket = relayTicket(state);
  if (!ticket) return undefined;
  if (typeof ticket.reply === 'string' || ticket.timedOut || ticket.failure) {
    retireRelayRequest(ticket, log);
    return ticket;
  }
  if (retiredRelayState(state, retiredWait)) {
    retireRelayRequest(ticket, log);
    return undefined;
  }
  if (fs.existsSync(temporaryRelayRequest(ticket))) return ticket;
  const { relayDir, id, timeoutMs, pollMs } = ticket;
  const file = path.join(relayDir, 'responses', `${id}.json`);
  // 卡片选择可能因换日或新来源而改变。先收原回包，再按同一份输入匹配结果。
  return runMemoryModelIO(async signal => {
    try {
      const text = await pollReply(file, { timeoutMs, pollMs, signal, sleep: sleepForPoll });
      return text === undefined ? { ...ticket, timedOut: true } : { ...ticket, reply: text };
    } catch (error) {
      signal?.throwIfAborted();
      return { ...ticket, failure: { message: error.message, code: error.code } };
    } finally {
      if (!signal?.aborted) retireRelayRequest(ticket, log);
    }
  });
}

function createSolCardCall({
  baseDir = requireDeploySection('paths').solCardDir,
  writerName = 'Sol',
  station = 'sol-card-writer',
  defaultModel = 'gpt-5.6-sol',
  heartbeatMaxAgeMs = 0,
  timeoutMs = 45 * 60 * 1000,
  pollMs = 2000,
  log = console.log,
  sleep = sleepForPoll,
} = {}) {
  const relayDir = path.resolve(baseDir);
  const requestDir = path.join(baseDir, 'requests');
  const responseDir = path.join(baseDir, 'responses');
  return async function solCardCall(messages, meta = {}, { effort = 'high' } = {}) {
    return runCardWriter([station, relayDir, meta, effort, messages], ticket => ticket?.settlement
      ? exchange(messages, meta, effort, ticket)
      : runMemoryModelIO(signal => exchange(messages, meta, effort, ticket, signal)));
  };

  async function exchange(messages, meta, effort, ticket, signal) {
    const offline = () => {
      if (!heartbeatMaxAgeMs) return null;
      const age = heartbeatAgeMs(baseDir);
      if (age <= heartbeatMaxAgeMs) return null;
      const error = new Error(`${writerName} 写手不在线（心跳 ${Number.isFinite(age) ? `${Math.round(age / 1000)} 秒前` : '没有'}）`);
      error.code = 'CARD_WRITER_OFFLINE';
      return error;
    };
    const resumed = ticket?.state;
    const settlement = ticket?.settlement;
    if (!resumed) {
      const before = offline();
      if (before) throw before;
      expireLateReplies(responseDir, requestDir);
    }
    const id = resumed?.id || randomBytes(16).toString('hex');
    if (resumed && !/^[a-f0-9]{32}$/.test(id)) throw new Error('续接的文件中继编号无效');
    const state = resumed || { relayDir, id, timeoutMs, pollMs, relayOwner: ticket?.relayOwner };
    const requestFile = path.join(requestDir, `${id}.json`);
    const responseFile = path.join(responseDir, `${id}.json`);
    const tmp = temporaryRelayRequest(state);
    if (!resumed) {
      ticket?.registerRelayDirectory?.(relayDir);
      // 临时文件只在未公布时存在，被 rename 消耗后绝不重新创建。
      prepareRelayRequest(tmp, { id, prompt: flattenMessages(messages), effort }, () => ticket?.save(state, true));
    }
    const publishing = !resumed || (!resumed.timedOut && !resumed.failure && resumed.reply === undefined && fs.existsSync(tmp));
    const onWait = () => {
      // 请求留在目录里时，runner 也可能已经读走。重启只等原回包，心跳仅用于新投递。
      const lost = publishing ? offline() : null;
      if (lost) throw lost;
    };
    try {
      if (resumed?.failure) throw Object.assign(new Error(resumed.failure.message), { code: resumed.failure.code });
      if (publishing) {
        fs.renameSync(tmp, requestFile);
        try { syncRelayDirectory(requestFile); }
        catch (error) {
          // 正式名可能已经被 runner 领取。续接票据已先落盘，继续收同号回包。
          log(`[${station}] ${id} 已公布、目录同步失败：${diagnosticError(error)}；回退可能重复`);
        }
        log(`[${station}] ${id.slice(0, 8)} 投递 kind=${meta.cardType || meta.repair || 'card'} effort=${effort}`);
      }
      const reply = resumed?.timedOut ? undefined : (resumed?.reply ??
        await pollReply(responseFile, { timeoutMs, pollMs, signal, sleep, onWait }));
      signal?.throwIfAborted();
      if (reply !== undefined) {
        const response = JSON.parse(reply);
        if (settlement && !publishSettlementReply(state, settlement, log)) settlement.protect = true;
        let saved = true;
        try { ticket?.save({ ...state, reply }, true); }
        catch (error) {
          saved = false;
          if (settlement) settlement.protect = true;
          log(`[${station}] ${id} 回包未写入任务检查点：${diagnosticError(error)}；保留原件`);
        }
        if (!settlement && saved && replyStillMatches(responseFile, id, reply)) {
          try { fs.unlinkSync(responseFile); } catch (_) {}
        }
        if (!response.ok) {
          const error = new Error(`${writerName} 写卡失败：已收到失败回包`);
          error.code = 'SOL_CARD_FAILED';
          throw error;
        }
        log(`[${station}] ${id.slice(0, 8)} 完成 effort=${response.actualEffort || effort} tokens=${response.tokens ?? '?'} chars=${response.text.length}`);
        return {
          choices: [{ finish_reason: 'stop', message: { content: response.text } }],
          _providerMeta: {
            purpose: 'card', provider: station, station,
            model: response.model || defaultModel, effort: response.actualEffort || effort,
          },
        };
      }
      const error = new Error(`${writerName} 写卡超时（${Math.round(timeoutMs / 60000)} 分钟没有结果）`);
      error.code = 'SOL_CARD_TIMEOUT';
      throw error;
    } finally {
      // 停机边界归还原票据。其他结局都撤下 runner 尚可领取的正式名。
      // 暂存回包在公布或保存失败时保留恢复入口，由 runner 接手。
      if (!signal?.aborted && !settlement) retireRelayRequest(state, log);
    }
  }
}

module.exports = { createSolCardCall, flattenMessages, heartbeatAgeMs, recoverRelayRequest,
  retireRelayRequest };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { syncRelayDirectory } = require('./relay-request-files.js');

function relayTicket(state) {
  const { relayDir, id, timeoutMs, pollMs, relayOwner, reply, timedOut, failure } = state;
  if (typeof relayDir !== 'string' || !path.isAbsolute(relayDir) || !/^[a-f0-9]{32}$/.test(id)
      || !Number.isFinite(timeoutMs) || !Number.isFinite(pollMs)) return undefined;
  return { relayDir, id, timeoutMs, pollMs, relayOwner, reply, timedOut, failure };
}

function retireRelayRequest(state, log = console.log, { syncMissing = false } = {}) {
  const { relayDir, id } = state;
  if (typeof relayDir !== 'string' || !path.isAbsolute(relayDir) || !/^[a-f0-9]{32}$/.test(id)) return;
  const file = path.join(relayDir, 'requests', `${id}.json`);
  try {
    try { fs.unlinkSync(file); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!syncMissing) return true;
    }
    syncRelayDirectory(file);
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT') log(`[card-writer] ${id} 正式请求清理未确认：${diagnosticError(error)}`);
  }
}

function retiredRelayState(state, retiredWait) {
  return retiredWait || state.publicationUncertain || state.replyReadDeferred || state.replyObserved;
}

function replyFile(state) {
  return path.join(state.relayDir, 'responses', `${state.id}.json`);
}

function readCandidate(file, id, { staged = false, strict = false } = {}) {
  try {
    if (!fs.lstatSync(file).isFile()) return {};
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    let raw;
    try {
      if (!fs.fstatSync(fd).isFile()) return {};
      raw = fs.readFileSync(fd);
    } finally { fs.closeSync(fd); }
    const reply = raw.toString('utf8');
    return { raw, reply, valid: raw.equals(Buffer.from(reply)) && validReply(reply, id, staged) };
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    if (strict) throw error;
    return {};
  }
}

function validReply(reply, id, staged) {
  try {
    const response = JSON.parse(reply);
    const complete = response?.ok === false
      || (response?.ok === true && typeof response.text === 'string' && response.text.trim());
    return Boolean(complete && (response.id === id || (!staged && response.id === undefined)));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return false;
  }
}

function replyDigest(reply) {
  return createHash('sha256').update(reply).digest('hex');
}

function reportConflict(id, log) {
  log(`[card-writer] ${id} 正式回包异常或与暂存回包字节不符；保留原件和请求`);
}

function selectRelayReply(state, { retiredWait, log }) {
  const ticket = relayTicket(state);
  if (!ticket || ticket.timedOut || ticket.failure) return {};
  if (typeof ticket.reply === 'string') {
    return validReply(ticket.reply, ticket.id, false) ? selection(ticket, ticket.reply, 'saved') : {};
  }
  if (retiredRelayState(state, retiredWait)) return {};
  const file = replyFile(ticket);
  // runner 先同步临时文件再改名为 .ready。先读它，再查优先的正式名，覆盖两次读取之间的发布。
  const staged = readCandidate(file + '.ready', ticket.id, { staged: true, strict: true });
  const formal = readCandidate(file, ticket.id, { strict: true });
  const protect = Boolean(formal && (!formal.valid || (staged && (!staged.valid || !formal.raw.equals(staged.raw)))));
  if (protect) reportConflict(ticket.id, log);
  if (formal?.valid) return selection(ticket, formal.reply, 'formal', protect);
  if (!formal && staged?.valid) return selection(ticket, staged.reply, 'staged');
  // 预算用尽时没有下一拍，保留异常回包供原有清理规则处理。
  return { protect };
}

// 暂存来源只用于本次调用，保存检查点时仍写原票据格式。
// 结算来源现在存进独立的任务记录，票据本身仍沿用原格式。
function selection(ticket, reply, source, protect = false) {
  return { state: { ...ticket, reply }, receipt: { id: ticket.id, source, digest: replyDigest(reply), protect } };
}

function sameBytes(candidate, reply) {
  return candidate?.raw?.equals(Buffer.from(reply));
}

function replyStillMatches(file, id, reply) {
  return typeof reply === 'string' && sameBytes(readCandidate(file, id), reply);
}

function publishSettlementReply(state, receipt, log) {
  if (receipt.protect || receipt.source !== 'staged') return !receipt.protect;
  const file = replyFile(state);
  try {
    // 硬链接以不覆盖的方式公布。原暂存名留到业务阶段耐久提交。
    try { fs.linkSync(file + '.ready', file); }
    catch (error) {
      // runner 可能刚刚把同一份暂存回包改成了正式名。
      if (!['EEXIST', 'ENOENT'].includes(error.code)) throw error;
    }
    const formal = readCandidate(file, state.id, { strict: true });
    if (formal && !sameBytes(formal, state.reply)) {
      reportConflict(state.id, log);
      return false;
    }
    if (!formal && readCandidate(file + '.ready', state.id, { staged: true, strict: true })) return false;
    syncRelayDirectory(file);
    return true;
  } catch (error) {
    log(`[card-writer] ${path.basename(file, '.json')} 暂存回包发布未确认：${diagnosticError(error)}`);
    return false;
  }
}

function finishStagedReply(state, file, log) {
  // 暂存时可能还没有标记。先耐久撤掉恢复入口，再清理正式回包，避免 runner 重领。
  if (!retireRelayRequest(state, log, { syncMissing: true })) return false;
  try { fs.unlinkSync(file + '.committed'); }
  catch (error) {
    if (error.code !== 'ENOENT') log(`[card-writer] ${state.id} 回包标记清理未确认：${diagnosticError(error)}`);
  }
  return true;
}

function unlinkObserved(file, state, log) {
  try { fs.unlinkSync(file); }
  catch (error) {
    if (error.code !== 'ENOENT') {
      log(`[card-writer] ${state.id} 回包清理未确认：${diagnosticError(error)}`);
      return false;
    }
  }
  return true;
}

function retainSettlementReply(state, log) {
  if (!relayTicket(state)) return;
  const marker = replyFile(state) + '.retain';
  try {
    fs.closeSync(fs.openSync(marker, 'wx', 0o600));
    syncRelayDirectory(marker);
  } catch (error) {
    if (error.code !== 'EEXIST') log(`[card-writer] ${state.id} 回包保留标记未确认：${diagnosticError(error)}`);
  }
}

function finishSettlementReply(state, receipt, log) {
  if (receipt.protect) return;
  const file = replyFile(state);
  const staged = readCandidate(file + '.ready', state.id, { staged: true, strict: true });
  const formal = readCandidate(file, state.id, { strict: true });
  if ((staged && !sameBytes(staged, state.reply)) || (formal && !sameBytes(formal, state.reply))) {
    reportConflict(state.id, log);
    return;
  }
  if (staged && !formal) return;
  if (staged) {
    const current = readCandidate(file + '.ready', state.id, { staged: true, strict: true });
    if (current && (!sameBytes(current, state.reply) || !sameBytes(readCandidate(file, state.id, { strict: true }), state.reply))) {
      reportConflict(state.id, log);
      return;
    }
    if (current && !unlinkObserved(file + '.ready', state, log)) return;
  }
  const current = readCandidate(file, state.id, { strict: true });
  if (current && !sameBytes(current, state.reply)) {
    reportConflict(state.id, log);
    return;
  }
  if (!finishStagedReply(state, file, log)) return;
  if (current && sameBytes(readCandidate(file, state.id, { strict: true }), state.reply)) unlinkObserved(file, state, log);
}

module.exports = { relayTicket, retiredRelayState, retireRelayRequest, replyDigest,
  selectRelayReply, publishSettlementReply, finishSettlementReply, retainSettlementReply, replyStillMatches };

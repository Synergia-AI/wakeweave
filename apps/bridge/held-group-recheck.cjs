// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { CONNECT_PHASE_CODES } = require('../../core/durable/connect-phase-failure.js');

// 群回复送达说不清、整批被扣住以后，桥先自己核实那几段到底进没进群，最多等 30 秒。证据只认两种：
//   ① 没确认的每一段，要么在建连阶段就失败（连不上、DNS 失败这类，按错误链里的传输码分；ECONNRESET 不算），
//      要么根本没发出去（发前先落盘的请求记录都没有）：确定没离开本机。
//   ② 群消息编号连续：发送开始前已经知道的最后一个编号，到之后收到的第一条（服务器时间比扣下晚够久）之间，
//      每个编号都对得上号（别人发的，或自己拿到回执的）。自己的消息桥收不到，所以没有空号就说明那条没进群。
//      「晚够久」至少 2 秒，并且不短于那次说不清的请求本身拖了多久：Telegram 当时有多慢，就至少等多久，
//      免得它在我们放弃以后才把那条落进群、编号排到闭合消息后面。拖得比核实窗口还长（比如 40 秒超时）就直接核实不了。
// 有证据才原样补发一次：和送达复核里的「补发」按钮同一条路、同一套防重，授权记录写明是桥补的、依据哪种证据。
// 核实不了、补发又说不清，都交回调用方去推那张让主人自己定的卡片；这里从不重试第二次。
const VERIFY_WINDOW_MS = 30_000;
const CLOSE_MARGIN_SEC = 2;
// Telegram 的 date 只有秒精度。允许桥钟比服务器慢 5 秒，旧更新晚到也不能提前闭合。
const CLOCK_SKEW_SEC = 5;

function isConnectPhase(part) {
  const original = part.original || {};
  const codes = Array.isArray(original.transportCodes) ? original.transportCodes : [];
  return part.status === 'failed' && original.httpStatus == null
    && codes.length > 0 && codes.every(code => CONNECT_PHASE_CODES.has(code));
}

function ackedMessageId(part) {
  const result = part.original?.result;
  const message = result?.result ?? result;
  return part.status === 'acked' && Number.isSafeInteger(message?.message_id) ? message.message_id : null;
}

function createHeldGroupRecheck({ witness, getCommand, isDraining = () => false, clock = Date.now }) {
  async function findEvidence(inspected, chatId, heldAt, heldTick) {
    const pending = inspected.parts.filter(part => part.status !== 'acked' && part.manualOutcome !== 'acked');
    if (!pending.length) return { settled: 'nothing_pending' };
    if (pending.some(part => !part.proven)) return { unverified: 'receipt_unavailable' };
    if (pending.every(part => part.status === 'not_attempted' || isConnectPhase(part))) {
      const codes = [...new Set(pending.flatMap(part => part.original?.transportCodes || []))];
      return { evidence: { kind: 'connect-phase', detail: codes.length ? codes.join(',') : 'not_attempted' } };
    }
    const ids = pending.filter(part => part.status !== 'not_attempted').map(part => part.original?.requestId);
    const start = witness.anchor?.(chatId, ids);
    if (!start) return { unverified: 'no-anchor' };
    const elapsed = heldTick - start.at;
    if (!Number.isFinite(elapsed) || elapsed < 0) return { unverified: 'timing_unavailable' };
    const margin = Math.max(CLOSE_MARGIN_SEC, Math.ceil(elapsed / 1000));
    if (margin * 1000 >= VERIFY_WINDOW_MS) return { unverified: 'slow_request' };
    const verdict = await witness.awaitVerdict(chatId, {
      afterId: start.afterId,
      observedAfterMs: heldTick + margin * 1000,
      notBeforeSec: Math.max(witness.serverCutoff(heldTick), Math.ceil(heldAt / 1000)) + margin + CLOCK_SKEW_SEC,
      ownIds: inspected.parts.map(ackedMessageId).filter(id => id !== null),
      timeoutMs: VERIFY_WINDOW_MS,
    });
    if (verdict.verdict !== 'absent') return { unverified: verdict.verdict, verdict };
    return { evidence: { kind: 'message-id-contiguous', detail: `#${verdict.afterId}→#${verdict.closingId}` } };
  }

  // 结果四种：resent（补发每段都拿到回执）、settled（已经没有要补的段，或主人已经自己处理了）、
  // resend-unconfirmed（补发又说不清、被挡，或核实完记录变了）、unverified（核实不了）。后两种调用方去推卡片。
  async function recheck(effectId, chatId, heldAt = clock()) {
    const heldTick = witness.monotonic?.();
    const command = getCommand();
    if (!command || typeof command.inspect !== 'function') return { outcome: 'unverified', reason: 'review_unavailable' };
    const inspected = await command.inspect(effectId);
    if (inspected.handled) return { outcome: 'settled', reason: 'owner_handled' };
    const found = await findEvidence(inspected, String(chatId), heldAt, heldTick);
    if (found.settled) return { outcome: 'settled', reason: found.settled };
    if (!found.evidence) return { outcome: 'unverified', reason: found.unverified, verdict: found.verdict };
    if (isDraining()) return { outcome: 'unverified', reason: 'draining', evidence: found.evidence };
    let resent;
    try { resent = await command.autoResend(effectId, found.evidence, inspected.rev); }
    catch (error) { return { outcome: 'resend-unconfirmed', reason: diagnosticError(error), evidence: found.evidence }; }
    if (resent.status === 'handled' || resent.status === 'nothing') return { outcome: 'settled', reason: resent.status, evidence: found.evidence };
    if (resent.status !== 'sent') return { outcome: 'resend-unconfirmed', reason: resent.status, evidence: found.evidence };
    return { outcome: resent.allAcked ? 'resent' : 'resend-unconfirmed', reason: resent.allAcked ? null : 'ack_missing',
      evidence: found.evidence, parts: resent.parts };
  }

  return { recheck };
}

module.exports = { createHeldGroupRecheck, VERIFY_WINDOW_MS, CLOSE_MARGIN_SEC };

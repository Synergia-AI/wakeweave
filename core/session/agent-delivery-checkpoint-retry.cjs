// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { CONNECT_PHASE_CODES, isConnectPhaseFailure } = require('../durable/connect-phase-failure.js');
const { telegramErrorDiagnostics } = require('../durable/telegram-error-diagnostics.js');

const RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_BACKOFF_MS = 10 * 60 * 1000;
const INVALID_FAILURE_SINCE = '失败时间戳无效（failureSince），待核对';
const PERMANENT = new Map([
  [400, '消息或目标无效'], [401, '机器人凭据无效'], [403, '机器人被屏蔽或无权发送'],
  [404, '目标不存在'], [410, '目标已撤销'], [413, '消息过长'], [422, '消息无效'],
]);

function retryPolicy(error) {
  const { status, transportCodes } = telegramErrorDiagnostics(error);
  const apiCode = Number(error?.telegramErrorCode);
  const code = status >= 400 ? status : apiCode;
  const seconds = Number(error?.retryAfter ?? error?.parameters?.retry_after);
  const retryAfter = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
  const throttle = code === 429 || retryAfter > 0;
  const unknown = (code >= 500 && code < 600) || Boolean(error?.deliveryOutcome === 'unknown' || error?.deliveryUnknown
    || error?.telegramDeliveryUnknown || error?.toolSideEffects)
    || (!status && !isConnectPhaseFailure(error)
      && /AbortError|TimeoutError|ECONNRESET|EPIPE|ETIMEDOUT|UND_ERR_(?:HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET)/
        .test([error?.name, ...transportCodes].join(' ')));
  const permanent = !unknown && !throttle && PERMANENT.has(code);
  let reason = transportCodes.join(',') || '发送端暂不可用';
  if (throttle) reason = 'Telegram 限流';
  else if (permanent) {
    const detail = code === 400 && /chat not found/i.test(error?.message) ? '找不到对话' : PERMANENT.get(code);
    reason = `Telegram ${code} ${detail}`;
  } else if (unknown) reason = '发送结果未知' + (transportCodes.length ? `（${reason}）` : '');
  else if (code >= 400 && code <= 599) reason = `Telegram ${code}`;
  const safeWait = Number(error?.retryAfterMs);
  const proof = { httpStatus: status, apiCode: Number.isInteger(apiCode) ? apiCode : undefined,
    partial: error?.partialDelivery === true, notSent: !unknown && (error?.notSent === true || isConnectPhaseFailure(error)) };
  return { permanent, unknown, throttle, reason, proof, wait: Math.max(
    Number.isFinite(retryAfter) ? retryAfter : 0, unknown && Number.isFinite(safeWait) ? safeWait : 0) };
}

function unresolvedFailure(row) {
  const failures = Array.isArray(row.failures) ? row.failures : [];
  const start = row.retryFrom ?? 0;
  if (!Number.isSafeInteger(start) || start < 0 || start > failures.length
      || row.attempts > failures.length - start) {
    return { reason: '失败历史不完整，无法核对送达结果' };
  }
  let long;
  for (const failure of failures.slice(start)) {
    if (!failure || failure.unknown !== false || typeof failure.reason !== 'string'
        || (failure.partial !== undefined && failure.partial !== false)
        || failure.httpStatus >= 500 || failure.apiCode >= 500 || /^Telegram 5[0-9]{2}(?: |$)/u.test(failure.reason)) {
      return { reason: failure?.reason || '失败记录不完整，需人工核对' };
    }
    // 旧版把带等待时间的网关失败和第二段拒绝都记成限流。只凭文案不能重发。
    if (failure?.reason === 'Telegram 限流' && !(failure.notSent === true && failure.partial === false
        && (failure.httpStatus === 429 || (failure.httpStatus === 200 && failure.apiCode === 429)))) {
      return { reason: '限流记录无法排除网关失败或部分送达，需人工核对' };
    }
    if (failure.partial === undefined) {
      long ??= JSON.parse(row.raw).text.length > 4000;
      if (long || !failure.reason.split(',').every(code => CONNECT_PHASE_CODES.has(code))) {
        return { reason: '旧通知缺少整封未发证据，需人工核对' };
      }
    }
  }
}

function recordFailure(row, policy, at, unknownIntervalMs) {
  const { permanent, unknown, reason, wait } = policy;
  const backoff = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** (row.attempts - 1));
  if (row.failureSince === undefined) row.failureSince = at;
  const delay = permanent ? 0 : Math.max(backoff, wait, unknown ? unknownIntervalMs : 0);
  row.nextAt = Math.max(row.nextAt, at + delay);
  row.possibleDuplicate ||= unknown;
  row.failures = [...(row.failures ?? []), { attempt: row.attempts, at, reason, unknown, ...policy.proof, nextAt: row.nextAt }];
  row.state = permanent || unknown ? 'manual' : 'pending';
  if (permanent || unknown) row.manualReason = reason;
}

function retryDeadline(row, at) {
  const since = row.failureSince;
  if (since === undefined) return Infinity;
  // 容许不超过一个重试窗口的时钟回拨。更远的未来值单独待核对。
  if (!Number.isFinite(since) || since < 0 || since > at + RETRY_WINDOW_MS) return null;
  return since + RETRY_WINDOW_MS;
}

const retryDue = (row, { replayAt = 0, throttledUntil = 0 } = {}) =>
  Math.max(row.nextAt, throttledUntil, row.replay || row.attempts ? replayAt : 0);

function pendingSchedule(rows, at, onManual) {
  let next, deadline = Infinity;
  for (const row of rows) {
    if (row.state !== 'pending') continue;
    const expiresAt = retryDeadline(row, at);
    if (expiresAt === null || expiresAt <= at) {
      onManual(row, expiresAt === null ? INVALID_FAILURE_SINCE : '持续失败已满 24 小时');
      continue;
    }
    deadline = Math.min(deadline, expiresAt);
    if (!next || (row.ledgerId === next.ledgerId && row.eventId < next.eventId)) next = row;
  }
  return { next, deadline };
}

// 旧盘面中的原因可能来自任意远端错误。只展示本模块能产生的类别。
function diagnosticReason(reason) {
  if (reason == null) return;
  if (typeof reason === 'string' && ([
    INVALID_FAILURE_SINCE, '持续失败已满 24 小时', '派发中断，结果未知', '发送端暂不可用',
    '失败历史不完整，无法核对送达结果', '限流记录无法排除网关失败或部分送达，需人工核对',
    '旧通知缺少整封未发证据，需人工核对', 'Telegram 限流',
  ].includes(reason) || /^Telegram [45]\d\d(?: (?:消息或目标无效|找不到对话|机器人凭据无效|机器人被屏蔽或无权发送|目标不存在|目标已撤销|消息过长|消息无效))?$/u.test(reason)
      || reason.split(',').every(code => CONNECT_PHASE_CODES.has(code)))) return reason;
  if (typeof reason === 'string' && reason.startsWith('发送结果未知')) return '发送结果未知';
  return '需人工核对原记录';
}

function describePending(row, state, at = Date.now()) {
  const deadline = retryDeadline(row, at);
  const review = row.state === 'pending' && (unresolvedFailure(row)
    || (deadline === null ? { reason: INVALID_FAILURE_SINCE } : deadline <= at ? { reason: '持续失败已满 24 小时' } : null));
  const automatic = row.state === 'pending' && row.attempts > 0;
  const status = row.sendActive ? '请求仍在途，等待退出' : review ? '重开需人工核对'
    : row.state === 'resolved' ? '已人工结案' : row.state === 'manual' ? '待人工' : automatic ? '暂时性失败，正在自动重试'
    : row.state === 'sending' ? '派发中，结果待确认' : row.state === 'pending' ? '等待投递'
      : row.state === 'confirmed' ? '已确认，原件待回收' : undefined;
  return { status, sendActive: Boolean(row.sendActive),
    reason: diagnosticReason(review?.reason ?? row.manualReason ?? row.failures?.at?.(-1)?.reason),
    nextAt: row.state === 'pending' ? retryDue(row, state) : row.nextAt,
    deadlineAt: row.state === 'sending' ? (Number.isFinite(row.sendDeadlineAt) ? row.sendDeadlineAt : undefined)
      : row.state === 'pending' && Number.isFinite(deadline) ? deadline : undefined,
    elapsedMs: Number.isFinite(deadline) ? Math.max(0, at - row.failureSince) : undefined };
}

function listManualRows(pending, state, at = Date.now()) {
  const rows = [];
  for (const row of pending.values()) {
    if (row.state !== 'manual') continue;
    const desc = describePending(row, state, at);
    rows.push({ ledgerId: row.ledgerId ?? null, eventId: row.eventId, reason: desc.reason || row.manualReason || '待人工处理',
      attempts: Number(row.attempts || 0), failureSince: row.failureSince ?? null });
  }
  return rows.sort((a, b) => a.eventId - b.eventId);
}

function findManualRow(pending, eventId, targetLedger = null) {
  const id = Number(eventId);
  if (!Number.isSafeInteger(id) || id < 1) return null;
  for (const row of pending.values()) {
    if (row.state !== 'manual' || row.eventId !== id) continue;
    if (targetLedger != null && row.ledgerId !== targetLedger) continue;
    return row;
  }
  return null;
}

module.exports = { unresolvedFailure, retryPolicy, recordFailure, retryDue, retryDeadline, INVALID_FAILURE_SINCE,
  pendingSchedule, describePending, listManualRows, findManualRow };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { sha256 } = require('./event-card-format');
const { appendIndexLine } = require('./event-card-index-io');

const EVENT_ATTEMPT_LIFETIME_LIMIT = 4;
// 线路或凭据故障会用尽卡片的尝试额度，即使事件本身能够生成。修复后追加计数边界，
// 追加一条重新计数的记录，失败次数和当天尝试次数都从它之后算。原来的失败记录一条不删。
function attemptRowsSinceReset(ports, dayKey, eventId) {
  const rows = ports.revisions();
  let start = 0, reset = null;
  rows.forEach((row, index) => {
    if (row?.type === 'event-attempt-reset' && row.dayKey === dayKey && row.eventId === eventId) { start = index + 1; reset = row; }
  });
  return { rows: rows.slice(start), reset };
}

function resetEventAttempts(ports, dayKey, eventId, reason) {
  if (!dayKey || !eventId || !String(reason || '').trim()) throw new Error('重新计数要写明哪天、哪件、为什么');
  return ports._withIndexLock(() => {
    const createdAt = new Date(ports.now()).toISOString();
    const row = { type: 'event-attempt-reset', schema: 1, dayKey, eventId, reason: String(reason).trim(),
      resetId: sha256(JSON.stringify([dayKey, eventId, createdAt])), createdAt };
    appendIndexLine(ports.indexFile, `${JSON.stringify(row)}\n`);
    ports._materializePendingIssues();
    return row;
  });
}

function beginEventAttempt(ports, dayKey, eventId, attemptDay) {
  return ports._withIndexLock((unresolved = []) => {
    // 每天重新尝试无法选材的卡会反复消耗调用。累计四次失败后留在待办供人工检查，原料和计划继续保留。
    const { rows, reset } = ports._attemptRowsSinceReset(dayKey, eventId);
    const everFailed = rows.filter((row) => row?.type === 'event-attempt-result'
      && row.dayKey === dayKey && row.eventId === eventId && row.completed === false).length;
    if (everFailed >= EVENT_ATTEMPT_LIFETIME_LIMIT) return null;
    const prior = rows.filter((row) => row?.type === 'event-attempt'
      && row.dayKey === dayKey && row.eventId === eventId && row.attemptDay === attemptDay);
    const cancelled = new Set(rows.filter((row) => row?.type === 'event-attempt-cancelled').map((row) => row.attemptId));
    const counted = prior.filter((row) => !cancelled.has(row.attemptId));
    if (counted.length >= 2) {
      const last = counted.at(-1);
      const recorded = rows.some((row) => row?.type === 'event-attempt-result'
        && row.attemptId === last.attemptId && row.needsAttention === true);
      if (!recorded) ports._finishEventAttempt(last, false, true);
      return null;
    }
    // 重新计数以后编号从 1 再来，attemptId 带上那条记录的编号，免得和同一处理日更早的尝试撞号。
    const identity = [dayKey, eventId, attemptDay, prior.length + 1, ...(reset ? [reset.resetId] : [])];
    const attemptId = sha256(JSON.stringify(identity));
    // 恢复较早的索引后可能重算出同一个哈希，先留给原票据，避免它取消一笔新尝试。
    if (unresolved.some(receipt => receipt.attemptId === attemptId)) return null;
    const attempt = { type: 'event-attempt', schema: 1, dayKey, eventId, attemptDay,
      number: counted.length + 1,
      attemptId,
      createdAt: new Date(ports.now()).toISOString() };
    appendIndexLine(ports.indexFile, `${JSON.stringify(attempt)}\n`);
    return attempt;
  });
}

function finishEventAttempt(ports, attempt, completed, needsAttention) {
  const row = { ...attempt, type: 'event-attempt-result', completed, needsAttention,
    createdAt: new Date(ports.now()).toISOString() };
  appendIndexLine(ports.indexFile, `${JSON.stringify(row)}\n`);
  ports._materializePendingIssues();
  return row;
}

function materializePendingIssues(ports) {
  const file = path.join(ports.directory, '事件卡待办.md');
  const text = ['# 事件卡待办', '', '源与既有卡均保留；无可用正文时不伪造降级卡。', '',
    ...ports.pendingEventIssues().map((issue) => `- ${issue.eventId}｜源日 ${issue.dayKey}｜`
      + `处理日 ${issue.attemptDay} 已尝试 ${issue.number} 次，等待补查或下一处理日重试（累计失败 ${EVENT_ATTEMPT_LIFETIME_LIMIT} 次后不再自动重试）。`), ''].join('\n');
  fs.writeFileSync(file + '.tmp', text, { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
}

function pendingEventIssues(ports) {
  const latest = new Map();
  for (const row of ports.revisions()) {
    if (row?.type === 'event-attempt-result') latest.set(JSON.stringify([row.dayKey, row.eventId]), row);
    // 重新计数之后还没出新结果的，不再挂在待办里。
    if (row?.type === 'event-attempt-reset') latest.delete(JSON.stringify([row.dayKey, row.eventId]));
  }
  const effective = ports.effectiveEvents();
  const withdrawn = ports.withdrawnEvents();
  return [...latest.values()].filter((row) => row.needsAttention && !effective.some((card) =>
    card.eventId === row.eventId && card.dayKeys.includes(row.dayKey))
    && !withdrawn.some((card) => card.eventId === row.eventId && card.dayKeys.includes(row.dayKey)));
}

module.exports = { attemptRowsSinceReset, resetEventAttempts, beginEventAttempt, finishEventAttempt,
  materializePendingIssues, pendingEventIssues };

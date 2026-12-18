// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { identity, validLedgerId, RETAINED_EVENTS } = require('./agent-delivery-checkpoint-file.cjs');

// v1 只有编号和原文见证。逐条保留来源，跨连接、跨快照都不能把普通的空账代回执当成 v1。
function restoreReceipt(row, version) {
  const receipt = { ledgerId: row.ledgerId ?? null, eventId: row.eventId, witness: row.witness };
  // 实时通知可能在观察账和正式件均写失败时先广播。必须等引擎补存或见到受保护原行。
  if (row.awaitingOriginal || (row.state === 'sending' && !row.fromOutbox)) receipt.awaitingOriginal = true;
  if (version === 1) receipt.legacyLedgerId = null;
  else if (receipt.ledgerId === null && (row.legacyLedgerId === null || validLedgerId(row.legacyLedgerId))) {
    receipt.legacyLedgerId = row.legacyLedgerId;
  }
  if (row.outboxProof === true && receipt.ledgerId) receipt.outboxProof = true;
  return receipt;
}

function upgradeReceipts(receipts, ledger, ledgerId, dirty) {
  if (!ledgerId) return;
  for (const [key, row] of receipts) {
    // 只绑定第一次握手的账代。此时还不能以它签收，必须等到原文相符。
    if (row.legacyLedgerId === null) {
      row.legacyLedgerId = ledgerId;
      dirty();
    }
    if (row.legacyLedgerId !== ledgerId || ledger?.rows.get(row.eventId)?.witness !== row.witness) continue;
    receipts.delete(key);
    const upgraded = { ledgerId, eventId: row.eventId, witness: row.witness };
    if (!receipts.has(identity(upgraded))) receipts.set(identity(upgraded), upgraded);
    dirty();
  }
}

// 故障期间先保留逐号见证，恢复后才能合并区间。原件回收后的交接证据随精确回执保存。
function createRecoveryEvidence(log) {
  const deferred = new Map();
  const conflicts = new Set();
  // 待发原文可以否决同号异文。连续末号还需要本次连接的帧、原账或交接证明。
  const unverified = new Map();

  function checkFrame(row) {
    const prior = unverified.get(row.eventId);
    if (prior && prior !== row.witness) conflict(row.eventId);
  }
  let overflow = false;

  function conflict(id) {
    if (!conflicts.has(id)) log(`[engine-checkpoint] 恢复见证冲突 event=${id}，保留缺口待人工核对`);
    conflicts.add(id);
  }

  function verifyNotification(row, ahead) {
    const index = ahead.findIndex(range => range.start <= row.eventId && range.end.eventId >= row.eventId);
    if (index < 0) return;
    // 先到的普通帧已经压成区间，内部没有逐号见证。发生冲突时撤销这段推断，留待原账重放。
    ahead.splice(index, 1);
    conflict(row.eventId);
  }

  function checkOutbox(row, ledger, markObserved) {
    checkFrame(row);
    const retained = ledger?.rows.get(row.eventId);
    if (retained && retained.witness !== row.witness) conflict(row.eventId);
    if (!retained) row.outboxProof = true;
    markObserved(row);
  }

  function defer(row) {
    const id = row.eventId;
    const prior = deferred.get(id);
    if (prior && prior.witness !== row.witness) conflict(id);
    if (deferred.size >= RETAINED_EVENTS && !prior) {
      if (!overflow) log(`[engine-checkpoint] 降级见证超上限，从 event=${id} 等待回放或人工核对`);
      overflow = true;
      return;
    }
    deferred.set(id, row);
  }

  function reconcile({ ledger, ledgerId, receipts, pending, damagedKeys, outbox, anchor, markObserved, settle }) {
    const seen = new Map();
    function check(row) {
      if (row.ledgerId !== ledgerId) return;
      const id = row.eventId;
      const prior = ledger.rows.get(id) ?? seen.get(id);
      if (prior && prior.witness !== row.witness) conflict(id);
      seen.set(id, row);
    }
    // 原账已知的通知在其回放帧到达前，也能否决同号的普通帧。
    if (ledgerId) {
      for (const row of ledger.rows.values()) {
        if (row.msg.type === 'notify') unverified.set(row.eventId, row.witness);
      }
    }
    for (const row of deferred.values()) check(row);
    // 旧引擎没有账代。上条连接的在途记录不能否决新连接上具有不同见证的同号事件。
    for (const row of pending.values()) {
      if (ledgerId || deferred.has(row.eventId)) check(row);
    }
    // 虽然原件还读不出，正式文件名保留的身份仍能识别同号冲突。
    for (const row of damagedKeys.values()) {
      check(row);
      if (row.ledgerId === ledgerId) unverified.set(row.eventId, row.witness);
    }
    for (const row of outbox) check(row);
    for (const row of receipts.values()) if (row.outboxProof) check(row);

    for (const row of pending.values()) {
      if (row.ledgerId !== ledgerId || conflicts.has(row.eventId)) continue;
      if (row.outboxProof || ledger.rows.get(row.eventId)?.witness === row.witness) {
        if (row.state === 'resolved' && ledgerId) settle(row);
        else markObserved(row);
      } else if (ledgerId && row.state !== 'confirmed' && row.state !== 'resolved') {
        unverified.set(row.eventId, row.witness);
      }
    }
    for (const row of receipts.values()) {
      if (row.outboxProof && row.ledgerId === ledgerId) settle(row);
    }
    for (const row of deferred.values()) {
      if (row.ledgerId !== ledgerId) continue;
      // 握手前的编号必须由原账或已核实的交接证明。实时区间不能替回放补洞。
      if (row.eventId <= anchor && !ledger.rows.has(row.eventId)) continue;
      settle(row);
    }
    deferred.clear();
  }

  return { defer, reconcile, conflict, checkFrame, checkOutbox, verifyNotification, blocked: id => conflicts.has(id) };
}

// 正式检查点损坏时，先把仍可核对的旧原件逐一转人工。新写入的通知走正常路径。
function preserveDamaged(pending, ledger, outbox, ledgerId) {
  function retain(row) {
    pending.set(identity(row), { ...row, state: 'manual', attempts: 0, nextAt: 0,
      possibleDuplicate: true, manualReason: '原检查点损坏，送达结果待核对' });
  }
  for (const { eventId, witness, raw, msg } of ledger.rows.values()) {
    if (msg.type === 'notify' && typeof msg.text === 'string') retain({ ledgerId, eventId, witness, raw });
  }
  for (const row of outbox) retain(row);
}

const { matchesVoid } = require('./agent-delivery-checkpoint-void.cjs');

function checkAnchor({ ledger, outbox, currentId, previousId, boundary, receipts, pending, unidentified, through, log }) {
  const priorId = boundary.eventId;
  const sameLedger = previousId !== null && currentId === previousId;
  // 比对已收到的原始行。裁剪换 inode 后只要见证行还在，仍是同一编号序列。
  const resolved = sameLedger && pending.get(identity({ ...boundary, ledgerId: currentId }));
  const matches = boundary.voidedFrom !== undefined ? sameLedger && matchesVoid(boundary, ledger)
    : (ledger.boundary.eventId === priorId && ledger.boundary.witness === boundary.witness)
    || (!ledger.rows.has(priorId) && (receipts.get(identity({ ...boundary, ledgerId: currentId }))?.outboxProof
      || (resolved?.state === 'resolved' && resolved.outboxProof)
      || outbox.some(row => row.ledgerId === currentId && row.eventId === priorId && row.witness === boundary.witness)));
  const trimmed = sameLedger && ledger.first > priorId;
  if (!unidentified && priorId && ((through !== null && priorId > through)
      || (previousId !== null && !sameLedger) || (!matches && !trimmed))) {
    // 回到零请求现存账，交给引擎报告实缺区间。保留精确匹配的独立投递回执。
    log(`[engine-checkpoint] 事件账身份无法核对 event=${priorId} first=${ledger.first} through=${through ?? '?'}；请求现存事件`);
    return false;
  } else if (priorId && trimmed) {
    log(`[engine-checkpoint] 账代已核对；被裁剪区间截至 event=${ledger.first - 1}，从 event=${priorId} 续收`);
  }
  return true;
}

function retainReceipts({ ledger, ledgerId, receipts, boundary, pending, activeReplay }) {
  // 只在成功取得当代原始行后淘汰，优先保全仍能重放的通知。
  // 交接写失败时，引擎会把相应原文留在普通观察窗之外。晚到的交接仍要查到回执。
  const visible = row => row.ledgerId === ledgerId && ledger.rows.get(row.eventId)?.witness === row.witness;
  for (const row of receipts.values()) {
    if (row.awaitingOriginal && visible(row)) delete row.awaitingOriginal;
  }
  const prioritized = [...receipts.values()].sort((a, b) => {
    return Number(visible(b)) - Number(visible(a)) || b.eventId - a.eventId;
  });
  return new Map(prioritized.filter((row, index) => index < RETAINED_EVENTS || visible(row)
    || row.awaitingOriginal || ledger.protectedKeys?.has(identity(row))
    || row.legacyLedgerId !== undefined || (row.outboxProof && row.eventId >= boundary.eventId)
    || pending.get(identity(row))?.state === 'confirmed'
    || (activeReplay && row.ledgerId === ledgerId && row.eventId > activeReplay.from
      && (activeReplay.through === null || row.eventId <= activeReplay.through)))
    .map(row => [identity(row), row]));
}

module.exports = { retainReceipts, checkAnchor, preserveDamaged, restoreReceipt, upgradeReceipts, createRecoveryEvidence };

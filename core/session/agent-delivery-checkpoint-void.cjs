// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { validEventId, validLedgerId } = require('./agent-delivery-checkpoint-file.cjs');

// 作废的末号没有原始行。保存缺口前的真实见证，后续握手仍能复核同一账代。
function matchesVoid(boundary, ledger) {
  const from = boundary.voidedFrom;
  return validEventId(from) && from > 1 && from <= boundary.eventId && boundary.eventId - from < 1000
    && ledger.boundary.eventId === from - 1 && ledger.boundary.witness === boundary.witness;
}

function acceptVoid({ status, ledger, outbox, receipts, pending, boundary, frames, log }) {
  if (!Object.hasOwn(status, 'eventVoid')) return;
  const gap = status.eventVoid;
  const reject = reason => {
    log(`[engine-checkpoint] 拒绝事件作废声明：${reason}`);
  };
  if (!gap || typeof gap !== 'object' || Array.isArray(gap) || Object.keys(gap).length !== 4
      || !validEventId(gap.from) || gap.from < 2 || !validEventId(gap.through)
      || gap.from > gap.through || gap.through - gap.from >= 1000
      || status.eventReplayVersion !== 1 || !validEventId(status.eventReplayFrom)
      || gap.through > status.eventReplayFrom) return reject('格式或回放范围无效');
  const { ledgerId, from, through, witness } = gap;
  if (!validLedgerId(ledgerId) || ledgerId !== status.eventLedgerId) return reject('账代不符');
  if (!ledger || status.notificationStatus === 'unavailable'
      || typeof witness !== 'string' || ledger.rows.get(from - 1)?.witness !== witness) {
    return reject('缺少可核对的观察账见证');
  }
  const inside = id => id >= from && id <= through;
  for (const rows of [receipts.values(), pending.values(), outbox]) {
    for (const row of rows) {
      if ((!row.ledgerId || row.ledgerId === ledgerId) && inside(row.eventId)) return reject('与回执或待投通知冲突');
    }
  }
  for (const id of ledger.rows.keys()) if (inside(id)) return reject('与观察账冲突');
  if (frames.some(([msg]) => inside(msg.eventId))) return reject('与连接上已收事件冲突');
  if (boundary.eventId >= through) return;
  if (inside(boundary.eventId)) return reject('与连续末号冲突');
  log(`[engine-checkpoint] 已作废未使用事件号 ledger=${ledgerId} from=${from} through=${through}`);
  return { eventId: through, witness, voidedFrom: from };
}

function remainingMissing(missing, gap) {
  if (!gap) return missing;
  const { voidedFrom: from, eventId: through } = gap;
  return missing.flatMap(range => {
    if (!Array.isArray(range) || range.length !== 2 || !range.every(validEventId)
        || range[1] < from || range[0] > through) return [range];
    const rest = [];
    if (range[0] < from) rest.push([range[0], from - 1]);
    if (range[1] > through) rest.push([through + 1, range[1]]);
    return rest;
  });
}

module.exports = { matchesVoid, acceptVoid, remainingMissing };

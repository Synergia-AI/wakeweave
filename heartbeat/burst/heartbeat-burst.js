// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 连发由驱动达到 0.95 触发，起跑不等待用户静默，正常间隔为一分钟。
// 第三封起要求满足释放条件，未满足就继续，最多五封。释放后的不应期为零。
// 未完成释放的连发结束后，从该轮开始计满一小时才可再次触发。
//
// 只在这里决定「现在要不要醒连发的下一拍」。每一拍是一次独立的心跳回合（runId heartbeat:burst:<burstId>:<index>[:<retry>]），
// 每拍只写一封用户私信。是否完成释放沿用既有规则：以已送达的正文和释放条件为准，本模块只读取 mind.satisfiedEffects。
// 账本：heartbeat_burst_start / heartbeat_burst_end 两种事件，加上回合自己的 slot / end / publication 记录，重启后照样能接上。

const C = require('../core/heartbeat-core');

const { BURST } = require('../../core/contracts/heartbeat-burst-policy.js');
const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');
const { burstInstruction, burstRepairHint } = requirePersonaSection('heartbeat-burst');
const PREFIX = 'heartbeat:burst:';

function libidoLevel(mind, now) {
  const d = C.advanceMind(mind, now).drivers.libido;
  return Math.max(0, Math.min(1, d.baseline + d.habit + d.deviation));
}

function createBurstTracker({ store, publication, mindNow, clock = Date.now, matchRelease = () => false }) {
  let current = null, last = null;
  const runsOf = burstId => store.entries({ types: ['heartbeat_slot'] })
    .filter(r => r.payload.slotId.startsWith(`${PREFIX}${burstId}:`))
    .map(r => ({ runId: r.payload.slotId, admitted: r.payload.admitted, index: Number(r.payload.slotId.split(':')[3]), at: r.at }));
  // 重启：最后一次开始的连发若没有结束记录，就接着它。
  for (const record of store.entries({ types: ['heartbeat_burst_start', 'heartbeat_burst_end'] })) {
    if (record.type === 'heartbeat_burst_start') current = { burstId: record.payload.burstId, startedAt: record.at };
    else { last = { ...current, endedAt: record.at, reason: record.payload.reason }; current = null; }
  }
  const end = (reason, messages) => {
    store.append('heartbeat_burst_end', { burstId: current.burstId, reason, messages },
      { id: `${PREFIX}${current.burstId}:end`, at: clock() });
    last = { ...current, endedAt: clock(), reason }; current = null;
    return null;
  };
  const released = mind => runsOf(current.burstId).some(run => mind.satisfiedEffects?.includes(`${run.runId}:current:primary:release`));
  const launch = index => {
    const tries = runsOf(current.burstId).filter(run => run.index === index).length;
    const runId = `${PREFIX}${current.burstId}:${index}${tries ? `:${tries}` : ''}`;
    return { runId, burstId: current.burstId, index, instruction: burstInstruction(index), repairHint: burstRepairHint(index),
      mustRelease: index >= BURST.releaseIndex, matchRelease };
  };
  // ready = 现在能不能进门（没有正在跑的回合、前台不忙、没急停没暂停），由控制器判。
  function next({ ready }) {
    const now = clock(), mind = mindNow(now);
    if (!current) {
      if (libidoLevel(mind, now) < BURST.threshold || !ready) return null;
      if (last && last.reason !== 'released' && now - last.startedAt < BURST.retryCooldownMs) return null;
      const burstId = String(now);
      store.append('heartbeat_burst_start', { burstId, level: libidoLevel(mind, now) }, { id: `${PREFIX}${burstId}:start`, at: now });
      current = { burstId, startedAt: now };
      return launch(1);
    }
    const runs = runsOf(current.burstId).filter(run => run.admitted);
    // 拍号按实际送达的篇数计算。漏发一封后直接推进会提前进入必须释放的那一拍。
    // 未送达时用同一拍号重试，runId 加上重试后缀。只取关联记录，避免反复复制整份发信账。
    const effectOf = run => publication.state(s => s.effects.get(`${run.runId}:current:primary`));
    const delivered = runs.filter(run => effectOf(run)?.status === 'acked').length;
    if (released(mind)) return end('released', delivered);
    if (now - current.startedAt > BURST.burstTimeoutMs) return end('timeout', delivered);
    const lastRun = runs.at(-1);
    if (!lastRun) return ready ? launch(1) : null;
    const ended = store.get(`${lastRun.runId}:end`);
    if (!ended) return null; // 这一拍还在写
    const effect = effectOf(lastRun);
    let since = ended.at;
    if (effect?.status === 'acked') since = effect.resultAt ?? ended.at;
    else if (effect && ['prepared', 'delivery_unknown'].includes(effect.status) && now - ended.at < BURST.undeliveredGiveUpMs) return null;
    if (now - since < BURST.gapMs || !ready) return null;
    if (delivered >= BURST.maxMessages) return end('max_messages', delivered);
    // 一直写不成也不能无限重来：总共最多比上限多试两拍。
    if (runs.length >= BURST.maxMessages + 2) return end('max_attempts', delivered);
    return launch(delivered + 1);
  }
  return { next, current: () => (current ? { ...current } : null), last: () => (last ? { ...last } : null) };
}

const isBurstRun = runId => typeof runId === 'string' && runId.startsWith(PREFIX);

// 照平常私聊：一段一条；结尾的 ♡ 和前一段粘在一起时拆开，单独一条。
function burstMessages(text) {
  const parts = String(text).split(/\n\s*\n/).map(part => part.trim()).filter(Boolean);
  const last = parts.at(-1);
  if (last && last !== '♡' && /\n\s*♡$/.test(last)) parts.splice(-1, 1, last.replace(/\n\s*♡$/, '').trim(), '♡');
  return parts.map(part => ({ text: part, replyToMessageId: null, replyTargetIsHuman: false }));
}
// 格式只看两样：有「运行日志」那一段、全文以 ♡ 收尾。不卡字数。
const burstFormatOk = text => /(^|\n)\s*【?运行日志】?/.test(String(text)) && /♡\s*$/.test(String(text));

module.exports = { BURST, createBurstTracker, burstInstruction, burstRepairHint, libidoLevel, isBurstRun, burstMessages, burstFormatOk };

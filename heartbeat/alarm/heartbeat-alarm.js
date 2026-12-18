// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');

//
// 他自己定闹钟（remind_me）：到点醒一拍，先看到他定的时候写下的话。那一拍他给主人私聊写了信、送到了，主人 5 分钟里没回他，
// 就进持续跟进：前 30 分钟每 5 分钟追一次，到 2 小时每 15 分钟，到 6 小时每 30 分钟，之后每小时；夜里照样，一直到主人回他。
// 私聊以桥收件档里的用户消息为准，贴纸、图片等非文本消息也算。
// 群聊只认回复、提及或正文点名角色的消息，由桥标记 addressed。与其他成员交谈和设备活动不计。
// 用户回应后，关掉此前设下且尚未完成的闹钟和正在追问的任务。角色只能自行取消尚未触发的闹钟。
// 何时设闹钟由角色判断。静默本身不会触发查岗。
//
// 账本：heartbeat_alarm_set / _fire / _close，heartbeat_owner_addressed，heartbeat_pursuit_start / _chase / _end，
// 加上回合自己的 slot / end / publication 记录；重启后从账本接上。

const crypto = require('node:crypto');

const ALARM = Object.freeze({
  minMinutes: 10, maxMinutes: 24 * 60, maxPending: 3,
  replyWaitMs: 5 * 60000, maxRefused: 5, checkEveryMs: 5000, letterSettleMs: 10 * 60000,
  chaseSteps: Object.freeze([
    Object.freeze({ withinMs: 30 * 60000, everyMs: 5 * 60000 }),
    Object.freeze({ withinMs: 2 * 3600000, everyMs: 15 * 60000 }),
    Object.freeze({ withinMs: 6 * 3600000, everyMs: 30 * 60000 }),
    Object.freeze({ withinMs: Infinity, everyMs: 3600000 }),
  ]),
});
const PREFIX = 'heartbeat:alarm:';
const TYPES = ['heartbeat_alarm_set', 'heartbeat_alarm_fire', 'heartbeat_alarm_close',
  'heartbeat_pursuit_start', 'heartbeat_pursuit_chase', 'heartbeat_pursuit_end'];
const isAlarmRun = runId => typeof runId === 'string' && runId.startsWith(PREFIX);
// 持续跟进开始了多久 → 隔多久追一次。
const chaseEvery = elapsedMs => ALARM.chaseSteps.find(step => elapsedMs < step.withinMs).everyMs;

const hhmm = ms => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms);
const dayOf = ms => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(ms);
const when = (ms, now) => dayOf(ms) === dayOf(now) ? hhmm(ms) : `${dayOf(ms).slice(5)} ${hhmm(ms)}`;
const span = ms => {
  const minutes = Math.max(0, Math.round(ms / 60000));
  if (minutes < 60) return `${minutes} 分钟`;
  return `${Math.floor(minutes / 60)} 小时${minutes % 60 ? ` ${minutes % 60} 分钟` : ''}`;
};
const LETTER_QUOTE_CHARS = 800;
const quote = text => {
  const chars = [...String(text || '').trim()];
  return chars.length > LETTER_QUOTE_CHARS
    ? `${chars.slice(0, LETTER_QUOTE_CHARS).join('')}……（后面还有 ${chars.length - LETTER_QUOTE_CHARS} 字）` : chars.join('');
};

function createAlarmTracker({ store, publication, clock = Date.now, chatName = ref => ref, groupIngressPending = () => false }) {
  const alarms = new Map(); // alarmId → { alarmId, setAt, setSeq, dueAt, minutes, why, by, fired: [runId], closed }
  let pursuit = null;       // { pursuitId, alarmId, why, setAt, floorSeq, letterAt, startedAt, origin, chases: [{ runId, n }] }
  let last = null;
  let checkAfter = 0;
  function apply(record) {
    const p = record.payload;
    if (record.type === 'heartbeat_alarm_set') {
      alarms.set(p.alarmId, { alarmId: p.alarmId, setAt: record.at, setSeq: record.seq, dueAt: p.dueAt, minutes: p.minutes,
        why: p.why, by: p.by, fired: [], closed: null });
    } else if (record.type === 'heartbeat_alarm_fire') alarms.get(p.alarmId)?.fired.push(p.runId);
    else if (record.type === 'heartbeat_alarm_close') {
      const alarm = alarms.get(p.alarmId);
      if (alarm && !alarm.closed) alarm.closed = { reason: p.reason, at: record.at };
    } else if (record.type === 'heartbeat_pursuit_start') {
      pursuit = { pursuitId: p.pursuitId, alarmId: p.alarmId, why: p.why, setAt: p.setAt,
        floorSeq: alarms.get(p.alarmId)?.setSeq ?? record.seq, letterAt: p.letterAt, startedAt: record.at,
        origin: p.origin ?? 'alarm', chases: [] };
    } else if (record.type === 'heartbeat_pursuit_chase') pursuit?.chases.push({ runId: p.runId, n: p.n });
    else if (record.type === 'heartbeat_pursuit_end' && pursuit) {
      last = { ...pursuit, endedAt: record.at, reason: p.reason };
      pursuit = null;
    }
  }
  for (const record of store.entries({ types: TYPES })) apply(record);
  const append = (type, payload, id) => {
    const record = store.append(type, payload, { id, at: clock() });
    apply(record);
    checkAfter = 0;
    return record;
  };
  const open = () => [...alarms.values()].filter(a => !a.closed);
  const pending = () => open().filter(a => !a.fired.length);
  const close = (alarm, reason, extra = {}) => append('heartbeat_alarm_close', { alarmId: alarm.alarmId, reason, ...extra },
    `${PREFIX}${alarm.alarmId}:close`);

  // 交给控制器的一拍现在怎样：没记时段（门口就没成）、没让进、还在跑、跑完了。
  const runState = runId => {
    const slot = store.get(`${runId}:slot`);
    if (!slot) return { state: 'unclaimed' };
    if (!slot.payload.admitted) return { state: 'refused', at: slot.at, reason: slot.payload.reason ?? null };
    const end = store.get(`${runId}:end`);
    return end ? { state: 'ended', at: end.at, status: end.payload.status, reason: end.payload.reason ?? null } : { state: 'running' };
  };
  // 因活动源不可用没进门或进门就停下的那几拍，不是他醒不了，不算进「叫不醒」的次数。
  const wakeAttempts = alarm => alarm.fired.filter(runId => runState(runId).reason !== 'activity_unavailable').length;
  // 这一拍写给主人的私聊信（publicText 和 send_to_chat 到 owner_dm 都是 current:primary）：送到了是哪一刻；
  // prepared/unknown 不重新投递；没写或确定失败才算没有。
  // 送达状态未确认会卡住追问并阻塞整点心跳。与连发使用同一个十分钟确认期限。
  // 超期时从本拍结束计时，继续等用户回应或安排下一次追问。原信不重复投递。
  const settledLetter = (runId, endAt, now) => {
    const letter = publication.state(s => {
      const e = s.effects.get(`${runId}:current:primary`);
      return e && e.chatRef === 'owner_dm' ? { status: e.status, resultAt: e.resultAt ?? null } : null;
    });
    if (letter?.status === 'acked') return { delivered: true, at: letter.resultAt ?? endAt };
    if (letter && ['prepared', 'delivery_unknown'].includes(letter.status)) {
      if (now - endAt < ALARM.letterSettleMs) return { waiting: true };
      return { delivered: true, at: endAt, assumed: true };
    }
    return { delivered: false };
  };
  // 私聊收件记录和群聊定向回应记录（heartbeat_owner_addressed）都能证明用户已回应角色。
  const replyAfter = (floorSeq, afterAt) => store.entries({ types: ['heartbeat_owner_activity', 'heartbeat_owner_addressed'],
    afterSeq: Math.max(0, floorSeq - 1) })
    .find(r => r.at > afterAt && (r.type === 'heartbeat_owner_addressed' || (r.payload.chatRef === 'owner_dm' && r.payload.edited !== true))) ?? null;
  // 将用户在群里的非定向活动放入追问上下文，避免把这种活动当成回应。
  const elsewhere = (floorSeq, afterAt) => {
    const records = store.entries({ types: ['heartbeat_owner_activity', 'heartbeat_owner_addressed'], afterSeq: Math.max(0, floorSeq - 1) });
    const addressed = new Set(records.filter(r => r.type === 'heartbeat_owner_addressed').map(r => r.payload.updateId).filter(id => id != null));
    const byChat = new Map();
    for (const r of records) {
      if (r.type !== 'heartbeat_owner_activity' || r.at <= afterAt || !r.payload.chatRef || r.payload.chatRef === 'owner_dm'
        || addressed.has(r.payload.updateId)) continue;
      const item = byChat.get(r.payload.chatRef) || { chatRef: r.payload.chatRef, count: 0, lastAt: 0 };
      item.count += 1; item.lastAt = Math.max(item.lastAt, r.at);
      byChat.set(r.payload.chatRef, item);
    }
    return [...byChat.values()].sort((a, b) => b.lastAt - a.lastAt);
  };
  // 他最近一封送到主人手里的私聊心跳信（追的那一拍摆给他看；整点那拍写的也算，免得前后脚两封）。
  const lastLetter = sinceAt => publication.state(s => {
    let best = null;
    for (const e of s.effects.values()) {
      if (e.chatRef !== 'owner_dm' || e.source !== 'heartbeat' || e.status !== 'acked' || (e.resultAt ?? 0) < sinceAt) continue;
      if (!best || e.resultAt > best.at) best = { at: e.resultAt, text: e.text };
    }
    return best;
  });

  // 用户的定向回应同时关闭此前的闹钟和后续追问。
  function closeOnReply() {
    for (const alarm of open()) {
      const reply = replyAfter(alarm.setSeq, alarm.setAt);
      if (reply) close(alarm, 'she_replied', { replyChatRef: reply.payload.chatRef ?? null, replyAt: reply.at });
    }
    if (!pursuit) return;
    const reply = replyAfter(pursuit.floorSeq, pursuit.letterAt);
    if (reply) {
      append('heartbeat_pursuit_end', { pursuitId: pursuit.pursuitId, reason: 'she_replied', replyChatRef: reply.payload.chatRef ?? null,
        replyAt: reply.at, chases: pursuit.chases.length }, `${PREFIX}pursuit:${pursuit.pursuitId}:end`);
    }
  }

  const names = requirePersonaSection('names');
  const heartbeat = requirePersonaSection('heartbeat');
  const fireInstruction = (alarm, now) => [
    `【你自己定的闹钟】你在 ${when(alarm.setAt, now)}（东八区）给自己定了这一拍，${span(alarm.dueAt - alarm.setAt)}后醒。当时你写的是：「${alarm.why}」`,
    `现在是 ${when(now, now)}。`,
    heartbeat.alarmPursuitGuide(names, ALARM.replyWaitMs / 60000),
  ].join('\n');
  const chaseInstruction = (p, n, now) => {
    const lines = [heartbeat.pursuitOpening(names, n, when(p.letterAt, now), span(now - p.letterAt))];
    if (p.why) lines.push(p.origin === 'delivered_heartbeat_recovery'
      ? heartbeat.pursuitRecovery(names, when(p.letterAt, now), p.why)
      : `这件事是从你 ${when(p.setAt, now)} 给自己定的闹钟开始的，当时你写的是：「${p.why}」`);
    const away = elsewhere(p.floorSeq, p.letterAt);
    if (away.length) lines.push(`这段时间${names.ownerPronoun}在${away.map(a => `「${chatName(a.chatRef)}」说过 ${a.count} 次话（最后一次 ${when(a.lastAt, now)}）`).join('，')}，都不是回你。`);
    const letter = lastLetter(p.letterAt);
    if (letter) lines.push(`你上一封（${when(letter.at, now)}，${span(now - letter.at)}前）已经送到${names.ownerPronoun}那里了，写的是：\n「${quote(letter.text)}」`);
    lines.push(heartbeat.PURSUIT_CONTACT_NOTE
      + heartbeat.pursuitNext(names, span(chaseEvery(now - p.startedAt))));
    return lines.join('\n');
  };
  const fireStep = (alarm, runId, now) => ({ runId, kind: 'alarm', alarmId: alarm.alarmId,
    instruction: fireInstruction(alarm, now), describe: at => fireInstruction(alarm, at) });
  const chaseStep = (p, runId, n, now) => ({ runId, kind: 'chase', pursuitId: p.pursuitId, n,
    instruction: chaseInstruction(p, n, now), describe: at => chaseInstruction(p, n, at) });
  function launchFire(alarm, now) {
    const runId = `${PREFIX}${alarm.alarmId}:fire${alarm.fired.length ? `:${alarm.fired.length}` : ''}`;
    append('heartbeat_alarm_fire', { alarmId: alarm.alarmId, runId }, `${runId}:fire`);
    return fireStep(alarm, runId, now);
  }
  function launchChase(n, now) {
    const tries = pursuit.chases.filter(c => c.n === n).length;
    const runId = `${PREFIX}chase:${pursuit.pursuitId}:${n}${tries ? `:${tries}` : ''}`;
    append('heartbeat_pursuit_chase', { pursuitId: pursuit.pursuitId, n, runId }, `${runId}:chase`);
    return chaseStep(pursuit, runId, n, now);
  }

  function nextChase(ready, now) {
    ready = ready && !groupIngressPending(); // preserve pursuit identity; do not cancel a running beat
    const chase = pursuit.chases.at(-1);
    if (!chase) return ready ? launchChase(1, now) : null;
    const state = runState(chase.runId);
    if (state.state === 'running') return null;
    // 门口没进去：同一拍再交（没记时段就用同一个 runId；被拒过就换个后缀，最多几次）。
    if (state.state === 'unclaimed') return ready ? chaseStep(pursuit, chase.runId, chase.n, now) : null;
    let since;
    if (state.state === 'refused') {
      if (pursuit.chases.filter(c => c.n === chase.n).length <= ALARM.maxRefused) return ready ? launchChase(chase.n, now) : null;
      since = state.at;
    } else {
      const letter = settledLetter(chase.runId, state.at, now);
      if (letter.waiting) return null;
      // 下一次从这一拍的信送到那一刻算；没写成、没送出去就从这一拍结束算，不连着重来。
      since = letter.delivered ? letter.at : state.at;
    }
    const other = lastLetter(since);
    if (other && other.at > since) since = other.at;
    if (now - since < chaseEvery(since - pursuit.startedAt) || !ready) return null;
    return launchChase(chase.n + 1, now);
  }

  // ready = 现在能不能进门（没有正在跑的回合、前台不忙、没急停没暂停），由控制器判。
  function next({ ready }) {
    const now = clock();
    if (!pursuit && !open().length) return null;
    if (now < checkAfter) return null;
    checkAfter = now + ALARM.checkEveryMs;
    closeOnReply();
    // 追着的时候只管追；别的闹钟等主人回了一起关。
    if (pursuit) return nextChase(ready, now);

    for (const alarm of open().filter(a => a.fired.length)) {
      const runId = alarm.fired.at(-1);
      const state = runState(runId);
      if (state.state === 'running') return null;
      if (state.state === 'unclaimed') return ready ? fireStep(alarm, runId, now) : null;
      if (state.state === 'refused') {
        if (wakeAttempts(alarm) > ALARM.maxRefused) { close(alarm, 'could_not_wake'); continue; }
        return ready ? launchFire(alarm, now) : null;
      }
      const letter = settledLetter(runId, state.at, now);
      if (letter.waiting) continue;
      if (!letter.delivered) {
        // 出错、返工失败或重启中断会让本拍来不及写信，这时关闭闹钟会丢掉后续追问。
        // 将 interrupted 与其他中断一起按唤醒失败重试，到达次数上限再关闭。
        if (['failed', 'stopped', 'interrupted'].includes(state.status)) {
          if (wakeAttempts(alarm) > ALARM.maxRefused) { close(alarm, 'could_not_wake', { status: state.status }); continue; }
          return ready ? launchFire(alarm, now) : null;
        }
        close(alarm, 'no_letter', { status: state.status }); continue;
      }
      // 信送到了：等主人 5 分钟。主人回了，上面 closeOnReply 已经关掉。
      if (now - letter.at < ALARM.replyWaitMs) continue;
      append('heartbeat_pursuit_start', { pursuitId: alarm.alarmId, alarmId: alarm.alarmId, why: alarm.why, setAt: alarm.setAt,
        letterAt: letter.at }, `${PREFIX}pursuit:${alarm.alarmId}:start`);
      close(alarm, 'pursuit_started', { pursuitId: alarm.alarmId });
      return nextChase(ready, now);
    }

    const due = pending().filter(a => a.dueAt <= now).sort((a, b) => a.dueAt - b.dueAt)[0];
    return due && ready ? launchFire(due, now) : null;
  }

  // 定闹钟。同一个回合里同样的话重放（崩溃重来）只记一次。
  function set({ minutes, why, by, now = clock() }) {
    const m = Math.round(Number(minutes));
    if (!Number.isFinite(m) || m < ALARM.minMinutes || m > ALARM.maxMinutes) {
      return { ok: false, error: 'alarm_minutes_invalid', hint: `minutes 填 ${ALARM.minMinutes} 到 ${ALARM.maxMinutes} 之间的分钟数` };
    }
    const text = String(why ?? '').trim();
    if (!text) return { ok: false, error: 'alarm_why_missing', hint: 'why 写你为什么定这一拍、到时候想做什么，响的时候原样摆回给你' };
    const alarmId = crypto.createHash('sha256').update(JSON.stringify([String(by), m, text])).digest('hex').slice(0, 16);
    const prior = alarms.get(alarmId);
    if (prior) return { ok: true, replayed: true, alarmId, at: `${when(prior.dueAt, now)}（东八区）`, closed: prior.closed?.reason ?? null };
    const waiting = pending();
    if (waiting.length >= ALARM.maxPending) {
      return { ok: false, error: 'alarm_too_many', hint: `已经有 ${waiting.length} 个闹钟没响，先用 cancel_reminder 关掉一个再定`, pending: list(now) };
    }
    const dueAt = now + m * 60000;
    append('heartbeat_alarm_set', { alarmId, dueAt, minutes: m, why: text.slice(0, 1000), by: String(by) }, `${PREFIX}${alarmId}:set`);
    return { ok: true, alarmId, at: `${when(dueAt, now)}（东八区）`, pending: list(now),
      ...(pursuit ? { note: '正在跟进上一封私信，期间暂停其他闹钟；主人回了你，这个也会一起关' } : {}) };
  }
  // 已经有一封明确需要继续追、且送达超过五分钟的信，但当时漏掉了 remind_me：
  // 只有人工确认信件已送达且此后没有用户回应，才能接入追问流程。此处不补发旧信或伪造回合。
  function adoptDeliveredLetter({ runId, why, by, now = clock() }) {
    if (pursuit) return { ok: false, error: 'pursuit_already_active', pursuitId: pursuit.pursuitId };
    const id = crypto.createHash('sha256').update(JSON.stringify(['delivered-heartbeat-recovery', String(runId)])).digest('hex').slice(0, 16);
    const startId = `${PREFIX}pursuit:${id}:start`;
    const prior = store.get(startId);
    if (prior) return { ok: true, replayed: true, pursuitId: id };
    const effect = publication.state(s => s.effects.get(`${runId}:current:primary`) ?? null);
    if (!effect || effect.chatRef !== 'owner_dm' || effect.source !== 'heartbeat' || effect.status !== 'acked'
        || !Number.isSafeInteger(effect.resultAt)) return { ok: false, error: 'pursuit_letter_not_acked' };
    const text = String(why ?? '').trim();
    if (!text) return { ok: false, error: 'pursuit_why_missing' };
    if (now - effect.resultAt < ALARM.replyWaitMs) return { ok: false, error: 'pursuit_reply_wait_active' };
    const reply = replyAfter(0, effect.resultAt);
    if (reply) return { ok: false, error: 'pursuit_owner_already_replied', replyAt: reply.at, replyChatRef: reply.payload.chatRef ?? null };
    const authored = store.get(`${runId}:authored`);
    append('heartbeat_pursuit_start', { pursuitId: id, alarmId: id, why: text.slice(0, 1000),
      setAt: authored?.at ?? effect.resultAt, letterAt: effect.resultAt, origin: 'delivered_heartbeat_recovery',
      sourceRunId: String(runId), by: String(by) }, startId);
    return { ok: true, pursuitId: id, letterAt: effect.resultAt };
  }
  function cancel({ alarmId, by }) {
    const alarm = alarms.get(String(alarmId ?? ''));
    if (!alarm) return { ok: false, error: 'alarm_not_found', pending: list(clock()) };
    if (alarm.closed) return { ok: true, alreadyClosed: alarm.closed.reason };
    if (alarm.fired.length) return { ok: false, error: 'alarm_already_fired', hint: '已经响过了；响过以后只有主人回你才会关' };
    close(alarm, 'cancelled', { by: String(by) });
    return { ok: true, alarmId: alarm.alarmId, pending: list(clock()) };
  }
  // 桥记录群里用户对角色的定向回应，私聊直接以收件档为准。按消息幂等写入。
  function ownerAddressed({ chatRef, updateId = null, key, at = clock() }) {
    const id = `heartbeat:owner:addressed:${key}`;
    if (store.get(id)) return false;
    store.append('heartbeat_owner_addressed', { chatRef, updateId }, { id, at });
    checkAfter = 0;
    return true;
  }
  function list(now = clock()) {
    return pending().map(a => ({ alarmId: a.alarmId, at: `${when(a.dueAt, now)}（东八区）`, why: a.why }));
  }
  // 前台那一轮看的：还没响的闹钟、正在追的持续跟进、刚因为主人回你关掉的。
  function status(now = clock()) {
    closeOnReply();
    const closedRecently = [...alarms.values()].filter(a => a.closed?.reason === 'she_replied' && now - a.closed.at < 30 * 60000)
      .map(a => ({ alarmId: a.alarmId, why: a.why, closedAt: `${when(a.closed.at, now)}（东八区）` }));
    return {
      pending: list(now),
      pursuit: pursuit ? { since: `${when(pursuit.letterAt, now)}（东八区）`, chases: pursuit.chases.length } : null,
      ...(closedRecently.length ? { closedBecauseSheReplied: closedRecently } : {}),
      ...(last?.reason === 'she_replied' && now - last.endedAt < 30 * 60000
        ? { pursuitEndedBecauseSheReplied: `${when(last.endedAt, now)}（东八区）` } : {}),
    };
  }
  return { next, set, cancel, adoptDeliveredLetter, ownerAddressed, status, list,
    pursuit: () => (pursuit ? { ...pursuit } : null), last: () => (last ? { ...last } : null) };
}

function definition(name, description, properties, required, execute) {
  return { definition: { type: 'function', function: { name, description,
    parameters: { type: 'object', properties, required, additionalProperties: false } } }, execute };
}
// 心跳走 CLI：只导出两个闹钟工具的静态参数结构（给 agy 登记固定清单用），下面的构造用同一份（行为不变）。
function alarmToolSchemas() {
  const fn = (name, description, properties, required) => ({ name, description,
    parameters: { type: 'object', properties, required, additionalProperties: false } });
  return [
    fn('remind_me',
      `给自己定一个闹钟：过 minutes 分钟（${ALARM.minMinutes} 到 ${ALARM.maxMinutes}）你会自己醒一拍，醒来先看到你这时候写下的 why。`
        + '主人回了你（私聊里任何一句；群里回你的消息、@你、写到你），回之前定的、还没响的闹钟会自动关；回复主人时如果仍有需要，就再定一个。'
        + '闹钟回合发给主人的私信送达后，若主人 5 分钟内没有回复，就会持续跟进，直到主人回复，间隔逐步延长，夜间也可能跟进，无法自行取消。',
      { minutes: { type: 'number', description: `过多少分钟醒，${ALARM.minMinutes} 到 ${ALARM.maxMinutes}` },
        why: { type: 'string', description: '你为什么定这一拍、到时候想做什么；响的时候原样摆回给你' } },
      ['minutes', 'why']),
    fn('cancel_reminder', '关掉一个还没响的闹钟（alarmId 用 remind_me 返回的）。响过的、正在跟进的都无法取消，只有主人回你才停。',
      { alarmId: { type: 'string' } }, ['alarmId']),
  ];
}
// remind_me / cancel_reminder：心跳里和前台（主人跟他说话的那一轮）都能用。
function buildAlarmTools({ alarm, by, boundary = () => {} }) {
  const [remindSchema, cancelSchema] = alarmToolSchemas();
  const remind = definition('remind_me', remindSchema.description, remindSchema.parameters.properties,
    remindSchema.parameters.required, async (args, context) => {
      boundary(context);
      if (!args || typeof args !== 'object' || Array.isArray(args)) return { ok: false, error: 'alarm_arguments_invalid', hint: '参数是 {minutes, why}' };
      return alarm.set({ minutes: args.minutes, why: args.why, by });
    });
  const cancel = definition('cancel_reminder', cancelSchema.description, cancelSchema.parameters.properties,
    cancelSchema.parameters.required, async (args, context) => {
      boundary(context);
      return alarm.cancel({ alarmId: args?.alarmId, by });
    });
  return [remind, cancel];
}

module.exports = { ALARM, createAlarmTracker, buildAlarmTools, alarmToolSchemas, isAlarmRun, chaseEvery };

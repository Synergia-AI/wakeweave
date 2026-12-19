// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const HOUR = 3600000;
const DAY = 24 * HOUR;
const BASELINES = Object.freeze({ attachment: .30, curiosity: .15, expression: .15,
  duty: .10, roam: .10, craft: .10, libido: .10, stress: 0, fatigue: .05 });
const DEFAULTS = Object.freeze({ intervalMs: 2 * HOUR, activityWindowMs: 600000,
  autonomousBudgetMs: 900000, yieldStepMs: 30000, yieldGraceMs: 2000,
  driveHalfLifeMs: 8 * HOUR, thoughtHalfLifeMs: DAY, thoughtHalfLifeStepMs: 12 * HOUR, thoughtHalfLifeMaxMs: 3 * DAY,
  maxActiveThoughts: 200, maxThoughtSourceIds: 20, maxThoughtAliases: 8 });
// 念头规则一改，旧的回放前缀缓存就不能再用（它是按旧规则算出来的）。回放把这个版本号
// 并进缓存键，改了规则就整段按新规则重算一次。
// 版本覆盖念头了结、别名和逐字相同的念头归并。了结可使用完全一致的原句。
const MIND_RULES_VERSION = '2026-10-19-thought-settle-text';
// 每多被一个回合触碰，念头的半衰期增加十二小时，最高七十二小时。持续念头也照常衰减，以免未再触碰的旧事长期占用念头池。
function thoughtHalfLifeMs(thought) {
  const touches = Math.max(1, Array.isArray(thought.sourceIds) ? thought.sourceIds.length : 1);
  return Math.min(DEFAULTS.thoughtHalfLifeMaxMs, DEFAULTS.thoughtHalfLifeMs + (touches - 1) * DEFAULTS.thoughtHalfLifeStepMs);
}

function timestamp(value, name = 'timestamp') {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${name}`);
  return value;
}
function interval(value) {
  timestamp(value, 'intervalMs');
  if (value === 0) throw new Error('intervalMs must be positive');
  return value;
}
function clamp(value, min = 0, max = 1) { return Math.min(max, Math.max(min, value)); }
function finite(value, name) {
  if (!Number.isFinite(value)) throw new Error(`Invalid ${name}`);
  return value;
}
function requiredId(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Missing ${name}`);
  return value;
}

function createSchedule(now, intervalMs = DEFAULTS.intervalMs) {
  return { epochMs: timestamp(now), intervalMs: interval(intervalMs), revision: 1,
    lastSlotIndex: 0, paused: false, activeRunId: null };
}

function reviseSchedule(schedule, { now, intervalMs, paused, expectedRevision, nextAt }) {
  if (expectedRevision !== schedule.revision) throw new Error('heartbeat_policy_conflict');
  timestamp(now);
  // 指定下次唤醒时刻时，倒推一个间隔作为起点，使第一个时段落在 nextAt，后续恢复原间隔。
  if (nextAt !== undefined) {
    if (!Number.isSafeInteger(nextAt) || nextAt <= now || nextAt - now > 30 * 86400000) throw new Error('heartbeat_next_at_invalid');
    if (intervalMs !== undefined || paused !== undefined) throw new Error('heartbeat_next_at_alone');
    return { ...schedule, revision: schedule.revision + 1, epochMs: nextAt - schedule.intervalMs, lastSlotIndex: 0 };
  }
  if (intervalMs !== undefined) interval(intervalMs);
  if (paused !== undefined && typeof paused !== 'boolean') throw new Error('Invalid paused');
  const frequencyChanged = intervalMs !== undefined && intervalMs !== schedule.intervalMs;
  const resume = schedule.paused && paused === false;
  const changed = frequencyChanged || (paused !== undefined && paused !== schedule.paused);
  if (!changed) return { ...schedule };
  return { ...schedule, revision: schedule.revision + 1,
    intervalMs: intervalMs ?? schedule.intervalMs, paused: paused ?? schedule.paused,
    epochMs: frequencyChanged || resume ? now : schedule.epochMs,
    lastSlotIndex: frequencyChanged || resume ? 0 : schedule.lastSlotIndex };
}

// Every elapsed slot is consumed once, including skips. Old slots never become queued work.
function claimSlot(schedule, now, context = {}) {
  timestamp(now);
  if (now < schedule.epochMs) return { due: false, reason: 'clock_before_epoch', schedule };
  const index = Math.floor((now - schedule.epochMs) / schedule.intervalMs);
  if (index <= schedule.lastSlotIndex) return { due: false, reason: 'not_due', schedule };
  const slotId = `heartbeat:${schedule.revision}:${schedule.epochMs}:${index}`;
  const next = { ...schedule, lastSlotIndex: index };
  let reason = null;
  if (context.off) reason = 'file_off';
  else if (schedule.paused) reason = 'paused';
  else if (schedule.activeRunId) reason = 'active';
  else if (context.foregroundRunning || context.foregroundPending) reason = 'foreground_busy';
  else if (context.activityAvailable === false) reason = 'activity_unavailable';
  else if (context.lastOwnerActivityAt != null) {
    timestamp(context.lastOwnerActivityAt);
    const elapsed = now - context.lastOwnerActivityAt;
    if (elapsed < 0) reason = 'owner_clock_anomaly';
    else if (elapsed <= DEFAULTS.activityWindowMs) reason = 'owner_recent';
  }
  if (!reason) next.activeRunId = slotId;
  return { due: true, admitted: !reason, reason, slotId, schedule: next,
    skippedSlots: Math.max(0, index - schedule.lastSlotIndex - 1) };
}

function yieldDeadline(run) {
  return run.yieldRequestedAt == null ? null : run.yieldRequestedAt + DEFAULTS.yieldStepMs;
}
function stepBoundary(run, now, { off = false, paused = false, elapsedMs = null, activityAvailable = true } = {}) {
  timestamp(now);
  if (off) return 'file_off';
  if (paused) return 'paused';
  if (!activityAvailable) return 'activity_unavailable';
  if (run.yieldRequestedAt != null) return 'owner_returned';
  if (elapsedMs !== null && (!Number.isFinite(elapsedMs) || elapsedMs < 0)) throw new Error('heartbeat_elapsed_invalid');
  if ((elapsedMs ?? now - run.startedAt) >= DEFAULTS.autonomousBudgetMs) return 'budget_exhausted';
  return null;
}

function createMind(now) {
  timestamp(now);
  return { updatedAt: now, drivers: Object.fromEntries(Object.entries(BASELINES).map(
    ([key, baseline]) => [key, { baseline, deviation: 0, habit: 0 }])),
  thoughts: [], appliedEvents: [], satisfiedEffects: [], feedbackSources: [] };
}
function advanceMind(mind, now) {
  timestamp(now);
  if (now < mind.updatedAt) throw new Error('mind_clock_rollback');
  const dt = now - mind.updatedAt;
  const next = structuredClone(mind);
  next.updatedAt = now;
  for (const [key, driver] of Object.entries(next.drivers)) {
    // 驱动力高于基线的部分只由 release 降低。低于基线时仍随时间回到基线。
    if (!(key === 'libido' && driver.deviation > 0)) driver.deviation *= 2 ** (-dt / DEFAULTS.driveHalfLifeMs);
    driver.habit *= .98 ** (dt / DAY);
  }
  for (const thought of next.thoughts) {
    if (thought.status !== 'active') continue;
    thought.strength *= 2 ** (-dt / thoughtHalfLifeMs(thought));
    if (thought.strength < .02) { thought.status = 'retired'; thought.retiredAt = now; }
  }
  return next;
}
function applyDriveEvent(mind, { sourceId, deltas }, now) {
  requiredId(sourceId, 'sourceId');
  if (!deltas || typeof deltas !== 'object' || Array.isArray(deltas)) throw new Error('Invalid deltas');
  for (const [key, value] of Object.entries(deltas)) {
    if (!Object.hasOwn(BASELINES, key)) throw new Error(`Unknown drive ${key}`);
    finite(value, 'drive delta');
    if (value < -.1 || value > .1) throw new Error('Drive delta outside [-0.1,0.1]');
  }
  const next = advanceMind(mind, now);
  if (next.appliedEvents.includes(sourceId)) return next;
  for (const [key, value] of Object.entries(deltas)) {
    const d = next.drivers[key];
    d.deviation = clamp(d.baseline + d.habit + d.deviation + value) - d.baseline - d.habit;
  }
  next.appliedEvents.push(sourceId);
  return next;
}

// 一件事可以有多个名字，topicKey 保留第一次记录时使用的名字，
// 其余叫过它的名字存在 aliases 里；用哪个名字碰到、了结，都是同一条。
function thoughtNames(thought) {
  return [thought.topicKey, ...(Array.isArray(thought.aliases) ? thought.aliases : [])];
}
function findActiveThought(thoughts, name) {
  return thoughts.find(t => t.status === 'active' && thoughtNames(t).includes(name)) ?? null;
}
// 一次触碰只成一条念头：按第一个名字找活着的那条（名字或别名对上都算），找不到再找一字不差的同一句话，
// 都没有才新记，第一个名字当名字、其余当别名。原来一句话挂两个名字就存两份，各自衰减、各自占位。
// 仅新记念头或并入逐字相同的内容时增加别名。按任一别名继续扩张会把不同的事情传递地并到一条记录。
function touchThought(mind, { topicKey, topicKeys = [topicKey], text, sourceId, drive, strength }, now) {
  const names = [...new Set(topicKeys)];
  if (!names.length) throw new Error('Invalid topicKey');
  for (const name of names) requiredId(name, 'topicKey');
  requiredId(text, 'thought text'); requiredId(sourceId, 'sourceId');
  if (!Object.hasOwn(BASELINES, drive)) throw new Error('Unknown thought drive');
  finite(strength, 'thought strength');
  if (strength < 0 || strength > 1) throw new Error('Invalid thought strength');
  const next = advanceMind(mind, now);
  let thought = findActiveThought(next.thoughts, names[0]);
  if (!thought) {
    // 一字不差的同一句话就是同一件事：并进那条，这次用的名字记成它的别名，之后用哪个名字了结都认。
    thought = next.thoughts.find(t => t.status === 'active' && t.text === text) ?? null;
    for (const name of thought ? names : []) {
      if (thoughtNames(thought).includes(name) || (thought.aliases?.length ?? 0) >= DEFAULTS.maxThoughtAliases) continue;
      (thought.aliases ||= []).push(name);
    }
  }
  if (!thought) {
    thought = { topicKey: names[0], text, drive, strength, createdAt: now, updatedAt: now,
      sourceIds: [], persistent: false, feedbackCount: 0, status: 'active' };
    if (names.length > 1) thought.aliases = names.slice(1, 1 + DEFAULTS.maxThoughtAliases);
    next.thoughts.push(thought);
  }
  if (!thought.sourceIds.includes(sourceId)) {
    thought.sourceIds.push(sourceId);
    // 只留最近 20 个来源：满 3 个就算持续、满 5 个半衰期就封顶，再多存只是让快照越滚越大。
    if (thought.sourceIds.length > DEFAULTS.maxThoughtSourceIds) {
      thought.sourceIds.splice(0, thought.sourceIds.length - DEFAULTS.maxThoughtSourceIds);
    }
    thought.text = text; thought.updatedAt = now; thought.strength = Math.max(thought.strength, strength);
    thought.persistent = thought.sourceIds.length >= 3;
  }
  const active = next.thoughts.filter(t => t.status === 'active').sort(
    (a, b) => a.strength - b.strength || a.updatedAt - b.updatedAt || a.topicKey.localeCompare(b.topicKey));
  for (const overflow of active.slice(0, Math.max(0, active.length - DEFAULTS.maxActiveThoughts))) {
    overflow.status = 'retired'; overflow.retiredAt = now; overflow.retireReason = 'capacity';
  }
  return next;
}

const FEEDBACK_LIFT = .05, FEEDBACK_HOURLY_CAP = .10;
// Shared hourly budget for rises that are not message impulses (his own
// experience self-report). Mirrors heartbeat-impulse-table.json hourlyCap;
// frozen here so replay never depends on a later table edit.
// 自评和消息冲击表共享额度定义。额度调整后要同步这里的冻结值，避免回放低估压力变化。
const SELF_REPORT_HOURLY_CAP = Object.freeze({ default: .10, libido: .30, stress: .30 });
function takeHourlyBudget(mind, drive, delta, now) {
  const state = impulseState(mind);
  state.window = state.window.filter(e => e.at > now - HOUR);
  const used = state.window.filter(e => e.drive === drive).reduce((sum, e) => sum + e.delta, 0);
  const granted = Math.max(0, Math.min(delta, capFor(SELF_REPORT_HOURLY_CAP, drive) - used));
  if (granted > 0) state.window.push({ at: now, drive, delta: granted });
  return granted;
}
function feedbackThought(mind, { topicKey, sourceId }, now) {
  requiredId(sourceId, 'feedback source');
  const next = advanceMind(mind, now);
  const dedup = `${topicKey}:${sourceId}`;
  const thought = findActiveThought(next.thoughts, topicKey);
  if (!thought || !thought.persistent || thought.strength < .85 || next.feedbackSources.includes(dedup)) return next;
  next.feedbackSources.push(dedup);
  // 单次依归增加 0.05，并与消息冲击共用每小时 0.10 的合计上限，避免单条消息让数值陡升。
  const state = impulseState(next);
  state.window = state.window.filter(e => e.at > now - HOUR);
  const used = state.window.filter(e => e.drive === thought.drive).reduce((sum, e) => sum + e.delta, 0);
  const lift = Math.max(0, Math.min(FEEDBACK_LIFT, FEEDBACK_HOURLY_CAP - used));
  if (lift > 0) state.window.push({ at: now, drive: thought.drive, delta: lift });
  const d = next.drivers[thought.drive];
  d.deviation = clamp(d.baseline + d.habit + d.deviation + lift) - d.baseline - d.habit;
  thought.strength *= .7;
  thought.feedbackCount += 1;
  if (thought.feedbackCount >= 3) { thought.status = 'resolved'; thought.resolvedAt = now; }
  return next;
}

function satisfyDrive(mind, { effectId, drive, receipt, release = null }, now) {
  requiredId(effectId, 'effectId');
  if (!Object.hasOwn(BASELINES, drive)) throw new Error('Unknown satisfied drive');
  if (release !== null) {
    finite(release.factor, 'release factor');
    if (release.factor < 0 || release.factor > 1) throw new Error('Invalid release factor');
    timestamp(release.refractoryMs, 'release refractoryMs');
    if (release.cooldownKey !== undefined) { requiredId(release.cooldownKey, 'release cooldownKey'); timestamp(release.cooldownMs, 'release cooldownMs'); }
  }
  const next = advanceMind(mind, now);
  // Preparing, attempting, and delivery-unknown are not experiences of success.
  if (!receipt || receipt.effectId !== effectId || receipt.status !== 'acked'
      || typeof receipt.receiptId !== 'string' || !receipt.receiptId.trim()) return next;
  if (next.satisfiedEffects.includes(effectId)) return next;
  if (release?.cooldownKey !== undefined) {
    const state = impulseState(next), last = state.cooldowns[release.cooldownKey];
    if (last !== undefined && now - last < release.cooldownMs) return next;
    state.cooldowns[release.cooldownKey] = now;
  }
  next.satisfiedEffects.push(effectId);
  const d = next.drivers[drive];
  // 确认释放比普通满足降得更多，并进入不接收冲击增量的不应期。普通前台回复只做轻量收敛，传 habit: false。
  d.deviation *= release ? release.factor : .5;
  if (release?.habit !== false) d.habit = Math.min(.12, d.habit + .006);
  if (release && release.refractoryMs > 0) impulseState(next).refractory[drive] = now + release.refractoryMs;
  return next;
}

// ── 消息冲击 ──
// A real message moves the drives immediately. Each (chat × drive) has its own
// cooldown; each drive has an hourly cap across all chats; a drive in its
// refractory window does not rise. Limits travel inside the operation so a
// later table edit never rewrites how an old message was counted.
const IMPULSE_RECENT = 40;
function impulseState(mind) {
  if (!mind.impulse || typeof mind.impulse !== 'object') {
    mind.impulse = { cooldowns: {}, window: [], refractory: {}, recent: [] };
  }
  for (const [key, empty] of [['cooldowns', {}], ['window', []], ['refractory', {}], ['recent', []]]) {
    if (mind.impulse[key] === undefined) mind.impulse[key] = empty;
  }
  return mind.impulse;
}
function impulseOutcome(mind, { chatKey, cooldownMs, hourlyCap, hit }, now) {
  const state = mind.impulse || {};
  if (hit.delta > 0 && (state.refractory?.[hit.drive] ?? -1) > now) return 'refractory';
  const last = state.cooldowns?.[`${chatKey}\u0000${hit.drive}`];
  if (last !== undefined && now - last < cooldownMs) return 'cooled';
  if (hit.delta > 0) {
    const used = (state.window || []).filter(e => e.drive === hit.drive && e.at > now - HOUR)
      .reduce((sum, e) => sum + e.delta, 0);
    if (used >= capFor(hourlyCap, hit.drive) - 1e-12) return 'capped';
  }
  return 'applied';
}
function capFor(hourlyCap, drive) {
  return typeof hourlyCap === 'number' ? hourlyCap : (hourlyCap[drive] ?? hourlyCap.default);
}
function applyImpulse(mind, { sourceId, chatKey, cooldownMs, hourlyCap, hits, excerpt = null, speaker = null }, now) {
  requiredId(sourceId, 'impulse sourceId'); requiredId(chatKey, 'impulse chatKey');
  timestamp(cooldownMs, 'impulse cooldownMs');
  if (typeof hourlyCap === 'number') finite(hourlyCap, 'impulse hourlyCap');
  else if (!hourlyCap || !Object.values(hourlyCap).every(Number.isFinite) || !Number.isFinite(hourlyCap.default)) throw new Error('Invalid impulse hourlyCap');
  if (!Array.isArray(hits) || !hits.length) throw new Error('Invalid impulse hits');
  for (const hit of hits) {
    if (!hit || !Object.hasOwn(BASELINES, hit.drive)) throw new Error('Unknown impulse drive');
    finite(hit.delta, 'impulse delta');
    if (hit.delta < -.1 || hit.delta > .1 || hit.delta === 0) throw new Error('Impulse delta outside [-0.1,0.1]');
    requiredId(hit.rule, 'impulse rule');
  }
  const next = advanceMind(mind, now);
  const state = impulseState(next);
  state.window = state.window.filter(e => e.at > now - HOUR);
  const seen = new Set();
  for (const hit of hits) {
    if (seen.has(hit.drive)) continue; // one message moves each drive at most once
    seen.add(hit.drive);
    const outcome = impulseOutcome(next, { chatKey, cooldownMs, hourlyCap, hit }, now);
    let delta = 0;
    if (outcome === 'applied') {
      delta = hit.delta;
      if (delta > 0) {
        const used = state.window.filter(e => e.drive === hit.drive).reduce((sum, e) => sum + e.delta, 0);
        delta = Math.min(delta, capFor(hourlyCap, hit.drive) - used);
        state.window.push({ at: now, drive: hit.drive, delta });
      }
      const d = next.drivers[hit.drive];
      const before = clamp(d.baseline + d.habit + d.deviation);
      d.deviation = clamp(before + delta) - d.baseline - d.habit;
      state.cooldowns[`${chatKey}\u0000${hit.drive}`] = now;
    }
    state.recent.push({ at: now, sourceId, chatKey, drive: hit.drive, rule: hit.rule, outcome,
      delta: Math.round(delta * 1e6) / 1e6, ...(typeof excerpt === 'string' && excerpt ? { excerpt: excerpt.slice(0, 40) } : {}),
      ...(typeof speaker === 'string' && speaker ? { speaker: speaker.slice(0, 20) } : {}) });
  }
  if (state.recent.length > IMPULSE_RECENT) state.recent.splice(0, state.recent.length - IMPULSE_RECENT);
  for (const [drive, until] of Object.entries(state.refractory)) if (until <= now) delete state.refractory[drive];
  return next;
}
// 角色可当场收起已完成或已过去的念头，避免只能等待自然衰减。
// 收起的念头原文留着（status resolved），心跳页放在「退休与了却的念头」里；以后再想起同名的事就新记一条。
// 名字对不上活着的念头就跳过，不为此返工。
function settleThoughts(mind, { names, sourceId }, now) {
  requiredId(sourceId, 'settle sourceId');
  const next = advanceMind(mind, now);
  for (const name of new Set(names)) {
    requiredId(name, 'settled topicKey');
    // 以这个名字为名的都收起；没有以它为名的，才收第一条把它当别名的（别名可能几条共用，不一并收掉）。
    const named = next.thoughts.filter(t => t.status === 'active' && t.topicKey === name);
    // 了结输入可能是念头原句。名字未命中时再匹配逐字相同的内容。
    const targets = named.length ? named : [findActiveThought(next.thoughts, name)
      ?? next.thoughts.find(t => t.status === 'active' && t.text === name)].filter(Boolean);
    for (const thought of targets) { thought.status = 'resolved'; thought.resolvedAt = now; thought.resolvedBy = sourceId; }
  }
  return next;
}
// 一次性收起分界点前写下且此后未再触碰的念头。保留原文，标为 retired / old_style，并记录在用户的 adjust 操作里供回放。
function sweepOldThoughts(mind, { sourceId, by, retireThoughtsBefore }, now) {
  requiredId(sourceId, 'adjust sourceId'); requiredId(by, 'adjust by'); timestamp(retireThoughtsBefore, 'retireThoughtsBefore');
  const next = advanceMind(mind, now);
  for (const thought of next.thoughts) {
    if (thought.status !== 'active' || thought.updatedAt >= retireThoughtsBefore) continue;
    thought.status = 'retired'; thought.retiredAt = now; thought.retireReason = 'old_style';
  }
  return next;
}
// 用户或终端显式调整单个驱动。单列为可重放操作，避免被当成一条用户消息。
function applyAdjust(mind, adjust, now) {
  if (Object.hasOwn(adjust, 'retireThoughtsBefore')) return sweepOldThoughts(mind, adjust, now);
  const { sourceId, drive, level, by } = adjust;
  requiredId(sourceId, 'adjust sourceId'); requiredId(by, 'adjust by');
  if (!Object.hasOwn(BASELINES, drive)) throw new Error('Unknown adjusted drive');
  finite(level, 'adjust level');
  if (level < 0 || level > 1) throw new Error('Adjust level outside [0,1]');
  const next = advanceMind(mind, now);
  const d = next.drivers[drive];
  const before = clamp(d.baseline + d.habit + d.deviation);
  d.deviation = level - d.baseline - d.habit;
  const state = impulseState(next);
  state.recent.push({ at: now, sourceId, chatKey: 'manual', drive, rule: 'manual', outcome: 'applied',
    delta: Math.round((level - before) * 1e6) / 1e6, speaker: by });
  if (state.recent.length > IMPULSE_RECENT) state.recent.splice(0, state.recent.length - IMPULSE_RECENT);
  return next;
}
// Cheap pre-check so a message that only meets cooldowns writes nothing.
function impulseWouldApply(mind, { chatKey, cooldownMs, hourlyCap, hits }, now) {
  return hits.some(hit => impulseOutcome(mind, { chatKey, cooldownMs, hourlyCap, hit }, now) === 'applied');
}
function intentScores(mind) {
  const totals = Object.fromEntries(Object.keys(mind.drivers).map(key => [key, 0]));
  // One passage tagged with several topics is one thought's worth of pull:
  // count the strongest copy of each (drive, text) once.
  const strongest = new Map();
  for (const thought of mind.thoughts) {
    if (thought.status !== 'active' || !Object.hasOwn(totals, thought.drive)) continue;
    const key = `${thought.drive}\u0000${thought.text}`;
    strongest.set(key, Math.max(strongest.get(key) ?? 0, thought.strength));
  }
  // Preserve each drive's addition order without rescanning all archived rows nine times.
  for (const [key, strength] of strongest) totals[key.slice(0, key.indexOf('\u0000'))] += strength;
  return Object.fromEntries(Object.entries(mind.drivers).map(([key, d]) =>
    [key, clamp(d.baseline + d.habit + d.deviation) + Math.min(.35, .35 * totals[key])]));
}

function wakeClock(now, lastOwnerMessageAt, source = null) {
  timestamp(now);
  if (lastOwnerMessageAt != null) timestamp(lastOwnerMessageAt);
  const nowDateOutOfRange = !Number.isFinite(new Date(now).getTime());
  const date = nowDateOutOfRange ? '超出日期显示范围' : new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric',
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23' }).format(now);
  const elapsedMs = lastOwnerMessageAt == null ? null : now - lastOwnerMessageAt;
  return { nowMs: now, nowAsiaShanghai: `${date} UTC+8`, nowDateOutOfRange, lastOwnerMessageAt,
    elapsedSinceOwnerMessageMs: elapsedMs != null && elapsedMs >= 0 ? elapsedMs : null,
    ownerClockAnomaly: elapsedMs != null && elapsedMs < 0, source };
}

module.exports = { takeHourlyBudget, BASELINES, DEFAULTS, MIND_RULES_VERSION, thoughtHalfLifeMs, timestamp, interval, createSchedule, reviseSchedule,
  claimSlot, yieldDeadline, stepBoundary, createMind, advanceMind, applyDriveEvent, touchThought,
  feedbackThought, satisfyDrive, intentScores, wakeClock, applyImpulse, impulseWouldApply, applyAdjust,
  settleThoughts, sweepOldThoughts, thoughtNames, findActiveThought };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');

const C = require('../core/heartbeat-core');
const { readMindAt, matchRecordedMind } = require('../mind/heartbeat-mind-delta');
const { THOUGHT_GUIDE, foregroundDeltaGuide, experienceMetrics, settleNames } = require('../core/heartbeat-experience-fields');
const { HEARTBEAT_MANUAL_HINT } = require('../mind/heartbeat-thought-view');
const { reduceExperience } = require('../core/heartbeat-experience-reducer');

function parseExperience(value, allowedSources) {
  const text = value => {
    if (typeof value !== 'string' || !value.trim()) throw new Error('experience_text_invalid');
    return value;
  };
  const sources = ids => {
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !allowedSources.has(id))) {
      throw new Error('experience_source_invalid');
    }
    // Provenance is a set: permutation cannot turn the same event into a new
    // drive reward. Persist the canonical form in the frozen history metadata.
    return [...new Set(ids)].sort();
  };
  const drive = key => {
    if (!Object.hasOwn(C.BASELINES, key)) throw new Error('experience_drive_invalid');
    return key;
  };
  if (!value || !Array.isArray(value.stateDelta) || !Array.isArray(value.thoughtTouches)) throw new Error('experience_lists_invalid');
  const stateDelta = value.stateDelta.map(change => {
    if (!change || !Number.isFinite(change.delta) || change.delta < -.1 || change.delta > .1) throw new Error('experience_delta_invalid');
    return { drive: drive(change.drive), delta: change.delta, fact: text(change.fact),
      reason: text(change.reason), sourceIds: sources(change.sourceIds) };
  });
  const thoughtTouches = value.thoughtTouches.map(thought => {
    if (!thought || !Number.isFinite(thought.strength) || thought.strength < 0 || thought.strength > 1
        || !Array.isArray(thought.topicKeys) || !thought.topicKeys.length) throw new Error('experience_thought_invalid');
    // 念头名和了结名字一样去掉前后空白。
    return { topicKeys: [...new Set(thought.topicKeys.map(key => text(key).trim()))], text: text(thought.text),
      drive: drive(thought.drive), strength: thought.strength, sourceIds: sources(thought.sourceIds) };
  });
  let experience = null;
  // 经历直接写成一串字也收，来源就是本轮；空字符串当没写。
  if (typeof value.experience === 'string') {
    value = { ...value, experience: value.experience.trim() ? { text: value.experience, sourceIds: [...allowedSources] } : null };
  }
  if (value.experience !== null) {
    const entry = value.experience;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('experience_invalid');
    experience = { text: text(entry.text), metrics: experienceMetrics(entry.metrics), sourceIds: sources(entry.sourceIds) };
  }
  // 了结的念头名字。没有就不带这个字段，旧记录的形状一个字节都不变。
  const settleThoughts = settleNames(value.settleThoughts);
  return { stateDelta, thoughtTouches, experience, ...(settleThoughts.length ? { settleThoughts } : {}) };
}

// 上游拼接并行或流式工具调用时可能在数组前补 null。剔除空项再校验。没有来源的变化不记录，也不改传入对象。
function dropNullPadding(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const ids = value => (Array.isArray(value) ? value.filter(id => id !== null && id !== undefined) : value);
  const entries = value => (Array.isArray(value)
    ? value.filter(item => item !== null && item !== undefined)
      .map(item => (item && typeof item === 'object' && !Array.isArray(item) ? { ...item, sourceIds: ids(item.sourceIds) } : item))
      .filter(item => !(item && typeof item === 'object' && Array.isArray(item.sourceIds) && item.sourceIds.length === 0))
    : value);
  const experience = args.experience && typeof args.experience === 'object' && !Array.isArray(args.experience)
    ? { ...args.experience, sourceIds: ids(args.experience.sourceIds) } : args.experience;
  return { ...args, stateDelta: entries(args.stateDelta), thoughtTouches: entries(args.thoughtTouches), experience };
}

// 私聊工具曾把空经历对象和单个 stateDelta 对象一起整笔拒收，
// 他不一定重试，那笔自评就丢了。只放宽形状：单个对象当一条、没写字的经历当没写、delta 夹到 ±0.1、
// fact 和 reason 只写一个就互相补上。出处照旧不替他猜。不改传入对象。
function lenientExperienceArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const list = value => (Array.isArray(value) ? value : value && typeof value === 'object' ? [value] : value ?? []);
  const said = value => typeof value === 'string' && value.trim();
  const stateDelta = list(args.stateDelta);
  const thoughtTouches = list(args.thoughtTouches);
  let experience = args.experience === undefined ? null : args.experience;
  if (experience && typeof experience === 'object' && !Array.isArray(experience) && !said(experience.text)) experience = null;
  return { ...args,
    stateDelta: Array.isArray(stateDelta) ? stateDelta.map(change => (change && typeof change === 'object' ? { ...change,
      ...(Number.isFinite(change.delta) ? { delta: Math.max(-.1, Math.min(.1, change.delta)) } : {}),
      fact: said(change.fact) ? change.fact : change.reason, reason: said(change.reason) ? change.reason : change.fact } : change)) : stateDelta,
    thoughtTouches: Array.isArray(thoughtTouches) ? thoughtTouches.map(thought => (thought && typeof thought === 'object'
      && !Array.isArray(thought.topicKeys) && typeof thought.topicKey === 'string' ? { ...thought, topicKeys: [thought.topicKey] } : thought)) : thoughtTouches,
    experience };
}

function createForegroundExperience({ context, turnId, controller, redact = value => value, packaging }) {
  const names = requirePersonaSection('names');
  const allowedSources = new Set(context.causalIds);
  let staged = null;
  const sourceIds = [...allowedSources];
  const tool = { sideEffectPhase: 'history_commit', definition: { type: 'function', function: {
    name: 'record_heartbeat_experience',
    description: `在本轮普通聊天中顺带记自己的经历、驱动变化或念头，不改变正文格式；只在正文历史提交后生效。fact是消息事实，reason是你的理解；不猜${names.owner}情绪。不表示工具或消息已成功。sourceIds只能使用本轮experienceSourceIds：${JSON.stringify(sourceIds)}；不能使用历史message_id、旧心跳编号或null。无法绑定本轮来源的内容不要记录。${foregroundDeltaGuide({ packaging })}${THOUGHT_GUIDE}${HEARTBEAT_MANUAL_HINT}`,
    parameters: { type: 'object', properties: {
      stateDelta: { type: 'array', items: { type: 'object', properties: {
        drive: { type: 'string', enum: Object.keys(C.BASELINES) }, delta: { type: 'number', minimum: -.1, maximum: .1 },
        fact: { type: 'string' }, reason: { type: 'string' }, sourceIds: { type: 'array', minItems: 1, items: { type: 'string', enum: sourceIds } },
      }, required: ['drive', 'delta', 'fact', 'reason', 'sourceIds'], additionalProperties: false } },
      thoughtTouches: { type: 'array', items: { type: 'object', properties: {
        topicKeys: { type: 'array', items: { type: 'string' }, description: '这件事的名字；同一件事用已有的词' },
        text: { type: 'string', description: '一句话说清挂在心上的那件事，不写此刻的场景' },
        drive: { type: 'string', enum: Object.keys(C.BASELINES) }, strength: { type: 'number', minimum: 0, maximum: 1 },
        sourceIds: { type: 'array', minItems: 1, items: { type: 'string', enum: sourceIds } },
      }, required: ['topicKeys', 'text', 'drive', 'strength', 'sourceIds'], additionalProperties: false } },
      settleThoughts: { type: 'array', items: { type: 'string' }, description: '已经办完、过去了的念头的名字，写了就当场收起；没有就不写' },
      experience: { anyOf: [{ type: 'null' }, { type: 'string', description: '一段文字：这一刻发生了什么、你什么感受' }, { type: 'object', properties: {
        text: { type: 'string', description: '一段文字：这一刻发生了什么、你什么感受' },
        metrics: { type: 'object', description: '不用填' },
        sourceIds: { type: 'array', minItems: 1, items: { type: 'string', enum: sourceIds } },
      }, required: ['text', 'sourceIds'], additionalProperties: false }] },
    }, required: ['stateDelta', 'thoughtTouches', 'experience'], additionalProperties: false },
  } }, execute: async args => {
    let checked;
    try { checked = parseExperience(dropNullPadding(lenientExperienceArgs(args)), allowedSources); }
    catch (error) {
      return { error: `工具参数校验失败：${diagnosticError(error)}`, applied: false,
        allowedSourceIds: sourceIds,
        instruction: 'sourceIds仅能使用allowedSourceIds中的本轮来源；不要替换旧事实的出处。请纠正可绑定本轮的条目，无法绑定的内容不要记录；仍需回答当前消息。' };
    }
    staged = redact(checked);
    return { status: 'prepared', applied: false, turnId };
  } };
  // 群回复把经历放在 JSON 顶层的 heartbeat 栏，与私聊工具使用同一参数格式。
  // 同一套校验、同一份暂存、同样在正文进历史以后才生效。来源编号没写或写了别的，就用这一批自己的编号；
  // fact、reason 只写了一个就互相补上。写坏了只丢这一栏、返回原因，不抛错，正文照发。
  const stageFromReply = value => {
    if (value === undefined || value === null) return { staged: false, reason: 'absent' };
    if (staged !== null) return { staged: false, reason: 'already_staged' };
    if (typeof value !== 'object' || Array.isArray(value)) return { staged: false, reason: 'not_object' };
    // 兼容字段名中混入不可见零宽字符的情况，匹配前剥掉这些字符，避免整栏漏读。
    const cleanKeys = item => (Array.isArray(item) ? item.map(cleanKeys)
      : item && typeof item === 'object' ? Object.fromEntries(Object.entries(item).map(([key, entry]) => [key.replace(/[\u200B-\u200D\u2060\uFEFF]/g, ''), cleanKeys(entry)]))
        : item);
    value = cleanKeys(value);
    const own = ids => {
      const kept = Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && allowedSources.has(id)) : [];
      return kept.length ? kept : [...sourceIds];
    };
    const list = item => (Array.isArray(item) ? item : item && typeof item === 'object' ? [item] : []);
    const filled = {
      stateDelta: list(value.stateDelta).filter(Boolean).map(change => ({ ...change,
        fact: typeof change.fact === 'string' && change.fact.trim() ? change.fact : change.reason,
        reason: typeof change.reason === 'string' && change.reason.trim() ? change.reason : change.fact,
        sourceIds: own(change.sourceIds) })),
      thoughtTouches: list(value.thoughtTouches).filter(Boolean).map(thought => ({ ...thought,
        topicKeys: Array.isArray(thought.topicKeys) ? thought.topicKeys : typeof thought.topicKey === 'string' ? [thought.topicKey] : thought.topicKeys,
        sourceIds: own(thought.sourceIds) })),
      experience: value.experience && typeof value.experience === 'object' && !Array.isArray(value.experience)
        ? { ...value.experience, sourceIds: own(value.experience.sourceIds) } : value.experience ?? null,
      ...(value.settleThoughts !== undefined ? { settleThoughts: value.settleThoughts } : {}),
    };
    let checked;
    try { checked = parseExperience(filled, allowedSources); }
    catch (error) { return { staged: false, reason: error.message }; }
    if (!checked.stateDelta.length && !checked.thoughtTouches.length && checked.experience === null && !checked.settleThoughts) {
      return { staged: false, reason: 'empty' };
    }
    staged = redact(checked);
    return { staged: true };
  };
  return { tool, stageFromReply, snapshot: () => staged === null ? null : structuredClone(staged),
    commit: actions => {
      if (actions === null || actions === undefined) return;
      const checked = parseExperience(actions, allowedSources);
      const recordId = `${turnId}:experience-record`;
      const prior = controller.store.get(recordId);
      if (prior) {
        if (JSON.stringify(prior.payload.actions) !== JSON.stringify(checked)) throw new Error('experience_replay_conflict');
        return;
      }
      const written = controller.updateMind(`${turnId}:experience`, current => reduceExperience(current, checked, turnId, controller.clock()),
        { kind: 'experience', turnId, actions: checked, at: controller.clock(),
          order: controller.store.lastSeq ?? controller.store.entries().at(-1)?.seq ?? 0 });
      const event = controller.store.get(`heartbeat:mind:${turnId}:experience`);
      // 回话路径使用快照，避免同步读取整份账本。
      // updateMind 返回的就是刚写进去的那份，哈希对上这一拍记录的 afterHash 就直接用；对不上（比如这一拍以前就写过、
      // 返回的是后来的脑子）才去账本里还原。重启后第一次记经历原来要从头套几千拍，卡住回话 17–47 秒。
      const mind = !Object.hasOwn(event.payload, 'mindDelta') ? event.payload.mind
        : matchRecordedMind(event.payload, written)?.mind ?? readMindAt(controller.store, event.seq);
      controller.store.append('heartbeat_foreground_experience', { turnId, actions: checked,
        driveSnapshot: structuredClone(mind.drivers) }, { id: recordId, at: controller.clock() });
    } };
}

module.exports = { parseExperience, reduceExperience, createForegroundExperience, dropNullPadding };

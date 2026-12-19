// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 把一轮里记下的经历（驱动变化、念头触碰、了结）归约进脑子：纯函数，只依赖心跳底座 heartbeat-core。
// 前台记感受（heartbeat/experience）现场用它，脑子回放（heartbeat/mind 的 replay）重放旧账也用它，两边必须是同一个归约；
// 原来写在 heartbeat-experience.js 里，回放为此依赖 experience，experience 又依赖 mind。正文原样搬来，heartbeat-experience.js 照旧导出它。

const C = require('./heartbeat-core');

function reduceExperience(mind, actions, turnId, now) {
  const settle = Array.isArray(actions.settleThoughts) ? actions.settleThoughts : [];
  if (!actions.stateDelta.length && !actions.thoughtTouches.some(thought => thought.topicKeys.length) && !settle.length) return mind;
  const original = mind;
  const events = new Set(actions.stateDelta.map(change => `${change.sourceIds.join('|')}:${change.drive}`));
  const feedback = new Set(actions.thoughtTouches.flatMap(thought => thought.topicKeys.map(topic => `${topic}:${turnId}`)));
  const applied = mind.appliedEvents.filter(id => events.has(id));
  const fed = mind.feedbackSources.filter(id => feedback.has(id));
  const active = mind.thoughts.filter(thought => thought.status === 'active');
  // This is a local mathematical working set, never a model/history view.
  // Retired originals and unrelated dedupe identities are restored unchanged below.
  mind = { updatedAt: mind.updatedAt, drivers: structuredClone(mind.drivers), thoughts: structuredClone(active),
    appliedEvents: applied, feedbackSources: fed, satisfiedEffects: [],
    // 反哺要和消息冲击共用每小时上限，因此计算时带上冲击账。
    ...(mind.impulse ? { impulse: structuredClone(mind.impulse) } : {}) };
  for (const change of actions.stateDelta) {
    // 只有确认释放才降低驱动力。描述适应或习惯的自评不起释放作用，负向
    // 驱动力自评一律不落账；真正的回落只走 release（已发出的回复）。
    if (change.drive === 'libido' && change.delta < 0) continue;
    // 依归的主要增量来自每次唤醒和回话的自评，
    // +0.05。往上的自评和消息冲击、念头反哺共用同一个每小时上限，往下照常。
    const sourceId = `${change.sourceIds.join('|')}:${change.drive}`;
    if (mind.appliedEvents.includes(sourceId)) continue;
    const delta = change.delta > 0 ? C.takeHourlyBudget(mind, change.drive, change.delta, now) : change.delta;
    if (delta === 0) continue;
    mind = C.applyDriveEvent(mind,
    { sourceId, deltas: { [change.drive]: delta } }, now);
  }
  // 先了结，再记新的——了结了又在同一回合重提同一个名字，就是又挂上了一件新的。
  if (settle.length) mind = C.settleThoughts(mind, { names: settle, sourceId: turnId }, now);
  const external = new Set();
  for (const thought of actions.thoughtTouches) {
    if (!thought.topicKeys.length) continue;
    // 一次触碰只成一条念头，几个名字是同一件事的别名（heartbeat-core touchThought）。
    mind = C.touchThought(mind, { topicKeys: thought.topicKeys, text: thought.text, sourceId: turnId,
      drive: thought.drive, strength: thought.strength }, now);
    // 只有真实的外部消息或作品回执能反哺。同一回合反复想到一件事，只计触碰，避免它自行强化。
    if ((thought.sourceIds || []).some(id => id !== turnId)) external.add(thought.topicKeys[0]);
  }
  for (const topicKey of external) mind = C.feedbackThought(mind, { topicKey, sourceId: turnId }, now);
  const complete = structuredClone(original);
  complete.updatedAt = mind.updatedAt; complete.drivers = mind.drivers;
  if (mind.impulse) complete.impulse = mind.impulse;
  let activeIndex = 0;
  for (let index = 0; index < complete.thoughts.length; index++) {
    if (original.thoughts[index].status === 'active') complete.thoughts[index] = mind.thoughts[activeIndex++];
  }
  for (const thought of mind.thoughts.slice(active.length)) complete.thoughts.push(thought);
  for (const id of mind.appliedEvents.slice(applied.length)) complete.appliedEvents.push(id);
  for (const id of mind.feedbackSources.slice(fed.length)) complete.feedbackSources.push(id);
  return complete;
}

module.exports = { reduceExperience };

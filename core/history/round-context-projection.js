// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { requirePersonaSection } = require('../contracts/persona-pack.js');

// 历史投影：存着的一轮（含心跳轮、发布稿、心跳账）给模型看时长成什么样。
// 历史仓库、折叠、语义包、上下文拼装、agy 交接都按同一份投影读历史，所以它属于 core/history。
// 这些函数原来和「引擎自主回合的能力令牌」写在 core/turn/heartbeat-context.js 一个文件里，
// 害得 core/history 为了读投影反过来依赖 core/turn；令牌留在原处，投影原样搬到这里。

// This view is only for heartbeat-tagged rounds. Ordinary user/tool records are
// not migrated, rewritten, or filtered by this feature.
function heartbeatProjection(round) {
  const hb = round?.heartbeat;
  if (!hb || hb.version !== 1 || hb.initiator !== 'engine' || typeof hb.runId !== 'string') return null;
  const lines = [];
  if (hb.publicText) lines.push(hb.publicText);
  for (const draft of hb.publicationTexts || []) lines.push(`写给 ${draft.chatRef} 的稿子：${draft.text}`);
  if (hb.experience?.text) lines.push(`经历：${hb.experience.text}`);
  for (const change of hb.stateDelta || []) lines.push(`驱动 ${change.drive} ${change.delta}：${change.reason}`);
  for (const thought of hb.thoughtTouches || []) lines.push(`念头：${thought.text}`);
  for (const summary of hb.deliverySummaries || []) lines.push(summary);
  return { initiator: 'engine', runId: hb.runId, text: lines.join('\n') || '自主回合记录（本轮没有可读发言）。' };
}

// 群聊读历史时，未标记的私聊轮会和群聊轮混在一起，
// 他分不出哪段只有他俩。只在给模型看的这份上套一行事实，存着的历史一个字不动，不拿走任何东西。
function isPrivateRound(round) {
  const zones = round?.provenance?.trustZones;
  return Array.isArray(zones) && zones.length > 0 && zones.every((zone) => zone === 'dm');
}
function labelPrivateUser(content) {
  const label = requirePersonaSection('dm').PRIVATE_ROUND_LABEL;
  if (typeof content === 'string') return `${label}\n${content}`;
  if (Array.isArray(content)) return [{ type: 'text', text: label }, ...content];
  return content;
}
function roundContextMessages(round, renderUser, renderAssistant, { labelPrivateRounds = false } = {}) {
  const heartbeat = heartbeatProjection(round);
  if (heartbeat) return [{ role: 'assistant', content: heartbeat.text }];
  const user = renderUser(round.user);
  return [{ role: 'user', content: labelPrivateRounds && isPrivateRound(round) ? labelPrivateUser(user) : user },
    { role: 'assistant', content: renderAssistant(round.assistant) + publicationProjection(round) }];
}

function publicationProjection(round) {
  const drafts = (round?.publication?.intents || []).filter(e => !e.current)
    .map(e => `\n写给 ${e.chatRef} 的稿子：${e.text}`).join('');
  const actions = round?.publication?.version === 1 ? round.publication.heartbeatExperience : null;
  if (!actions) return drafts;
  const names = requirePersonaSection('names');
  const lines = [];
  if (actions.experience?.text) {
    lines.push(`${names.agent}自己的经历：${actions.experience.text}`);
    const metrics = Object.entries(actions.experience.metrics || {}).map(([key, value]) => `${key}=${value}`);
    if (metrics.length) lines.push(`经历指标：${metrics.join('，')}`);
  }
  for (const change of actions.stateDelta || []) {
    lines.push(`驱动 ${change.drive} ${change.delta}；记录所据事实：${change.fact}；${names.agent}的理解：${change.reason}`);
  }
  for (const thought of actions.thoughtTouches || []) lines.push(`${names.agent}的念头：${thought.text}`);
  // 以前这几行直接接在他回复的屁股后面，他把「回复就长这样」学了去，
  // 原样写进发给用户的私聊。套一层壳说清这是桥记的账、不是说出口的话。
  return drafts + (lines.length
    ? `\n\n〔桥记的心跳账，不是你发出去的话；回复里不要写这种格式〕\n${lines.join('\n')}\n〔心跳账完〕` : '');
}

module.exports = { heartbeatProjection, roundContextMessages, publicationProjection };

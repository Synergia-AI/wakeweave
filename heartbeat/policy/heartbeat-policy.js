// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');

// 心跳名册是和代码一起发布的资料文件，位置由 deploy-root.js 的资料表决定。
const approvedRoster = require('./heartbeat-roster.js');
const { DEFAULTS, interval, wakeClock } = require('../core/heartbeat-core');

// 名册里反复出现、对认路没有信息量的套话备注。
const BOILERPLATE_NOTES = new Set(['登记11群之一，实际群门/平台权限以发送前检查为准', '本轮登记，实际回复不保证']);
const informativeNote = note => typeof note === 'string' && note.trim() !== '' && !BOILERPLATE_NOTES.has(note.trim());

function validateRoster(roster) {
  if (roster.groupGateMode !== 'A' || roster.messageMode !== 'any_owner_message') throw new Error('Invalid heartbeat group policy');
  const refs = new Set();
  for (const target of roster.targetCatalog) {
    if (typeof target.chatRef !== 'string' || refs.has(target.chatRef)
        || !/^-\d+$/.test(roster.hostRegistry[target.chatRef] ?? '')
        || !Array.isArray(target.memberNames) || typeof target.displayName !== 'string') throw new Error('Invalid heartbeat roster');
    refs.add(target.chatRef);
  }
  for (const key of ['heartbeatTargets', 'foregroundTargets', 'activityGroups']) {
    if (!Array.isArray(roster[key]) || new Set(roster[key]).size !== roster[key].length
        || roster[key].some(ref => !refs.has(ref))) throw new Error(`Invalid ${key}`);
  }
  return roster;
}

class HeartbeatPolicy {
  constructor({ roster = approvedRoster, effectiveGroupGate, ownerChatId }) {
    if (typeof effectiveGroupGate !== 'function' || ownerChatId == null) throw new Error('Heartbeat policy needs live gate and owner chat');
    this.roster = structuredClone(validateRoster(roster));
    this.effectiveGroupGate = effectiveGroupGate;
    this.ownerChatId = String(ownerChatId);
  }
  resolveTarget(chatRef, source, { allowClosed = false } = {}) {
    if (chatRef === 'owner_dm') return { chatRef, chatId: this.ownerChatId, enabled: true };
    const scope = source === 'heartbeat' ? 'heartbeatTargets' : source === 'foreground' ? 'foregroundTargets' : null;
    if (!scope || !this.roster[scope].includes(chatRef)) throw new Error('heartbeat_target_not_allowed');
    const chatId = this.roster.hostRegistry[chatRef];
    const enabled = !!this.effectiveGroupGate(chatId);
    if (!enabled && !allowClosed) throw new Error('heartbeat_group_closed');
    return { chatRef, chatId, enabled };
  }
  activityRef(chatId) {
    if (String(chatId) === this.ownerChatId) return 'owner_dm';
    return this.roster.activityGroups.find(ref => this.roster.hostRegistry[ref] === String(chatId)) ?? null;
  }
  // 群聊每轮都会附上名册投影，需要控制长度。
  // 只给他认路要用的：群名、别名、谁在、干什么的、开没开；有实际信息的可达备注留着，
  // 套话备注、名单出处日期、覆盖度、名册版本不再每轮喂（名册文件里原样都在）。
  modelTargets(source) {
    const scope = source === 'heartbeat' ? 'heartbeatTargets' : source === 'foreground' ? 'foregroundTargets' : null;
    if (!scope) throw new Error('Invalid target catalog source');
    return this.roster.targetCatalog.filter(t => this.roster[scope].includes(t.chatRef)).map(t => {
      const item = { chatRef: t.chatRef, displayName: t.displayName, memberNames: [...t.memberNames], purpose: t.purpose,
        enabled: !!this.effectiveGroupGate(this.roster.hostRegistry[t.chatRef]) };
      if (t.aliases?.length) item.aliases = [...t.aliases];
      if (informativeNote(t.reachabilityNote)) item.note = t.reachabilityNote;
      return item;
    });
  }
  modelPersonToChats() {
    return Object.fromEntries(Object.entries(this.roster.personToChats).map(([person, route]) => {
      const item = { memberChatRefs: [...route.memberChatRefs], preferredRelationshipChatRef: route.preferredRelationshipChatRef };
      if (informativeNote(route.reachabilityNote)) item.note = route.reachabilityNote;
      return [person, item];
    }));
  }
  activityClock({ now, lastOwnerActivityAt = null, lastOwnerActivitySource = null, lastOwnerActivitySeq = null }) {
    return { scope: 'owner_dm_and_approved_activity_groups', groupCount: this.roster.activityGroups.length,
      windowMs: DEFAULTS.activityWindowMs, lastOwnerActivitySeq,
      clock: wakeClock(now, lastOwnerActivityAt, lastOwnerActivitySource) };
  }
  dynamicTail({ now, lastOwnerMessageAt = null, lastOwnerMessageSource = null,
    lastOwnerActivityAt = null, lastOwnerActivitySource = null, lastOwnerActivitySeq = null, deliverySummaries = [] }) {
    const names = requirePersonaSection('names');
    return { kind: 'heartbeat_runtime_context', initiator: 'engine',
      clock: wakeClock(now, lastOwnerMessageAt, lastOwnerMessageSource),
      activity: this.activityClock({ now, lastOwnerActivityAt, lastOwnerActivitySource, lastOwnerActivitySeq }),
      targets: this.modelTargets('heartbeat'), personToChats: this.modelPersonToChats(), deliverySummaries,
      note: `这是自主醒来的系统资料，不是${names.owner}说的话；没有消息不代表${names.ownerPronoun}睡着。` };
  }
}

function frequencyPreview(intervalMs) {
  interval(intervalMs);
  return { intervalMs, slotsPerDay: 86400000 / intervalMs,
    requiresLightConfirmation: intervalMs < DEFAULTS.activityWindowMs };
}

module.exports = { HeartbeatPolicy, validateRoster, frequencyPreview };

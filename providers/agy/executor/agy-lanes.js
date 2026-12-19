// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/*
 * agy-lanes.js —— 三条车道（私聊、心跳、群聊）与「这一轮能不能交给 agy」（从 agy-main-executor.js 拆出，行为不变）
 *
 * 输入：一轮的 input（context、parts、autonomous……）和执行器给的一个只读「关卡视图」gate：
 *   { stopped, state, scope, lanes, toolsEnabled, heartbeatBurst, groupZones, windowInput,
 *     isOwner(senderId), attachmentVerdict(context, parts), quotaCooling(), busyPaused() }
 *   函数型的几项按原来的顺序在用到时才调（时钟、附件判定都是惰性的）。
 * 输出：{ ok, reason }、车道名、车道的观察面。
 * 状态：车道运行态对象（createLaneRuntime 造出来）归执行器持有（this.lanes），这里的函数只读它。
 */

const { heartbeatRuntime } = require('../../../core/turn/heartbeat-context.js');

// 三条车道（私聊之外的两条）：心跳、群聊。
const LANES = Object.freeze(['heartbeat', 'group']);
const GROUP_ZONES = Object.freeze(['family_group', 'external_group']);
// 心跳的合约栏位：私聊稿整份是一个带这些栏位的 JSON 对象，就是被心跳的交账格式带偏了
const HEARTBEAT_CONTRACT_KEYS = Object.freeze(['publicText', 'stateDelta', 'thoughtTouches', 'experience', 'deliveryRefs', 'artifactRefs', 'settleThoughts']);

/** 这一轮属于哪条车道：心跳（看心跳能力，不看 source 字符串）、群聊、私聊（含终端）。 */
function laneOf(input) {
  const ctx = input?.context || {};
  if (heartbeatRuntime(ctx) || input?.autonomous || ctx.source === 'heartbeat') return 'heartbeat';
  if (ctx.isGroup) return 'group';
  return 'dm';
}

/** 心跳这一拍的种类：闹钟/持续跟进、手动醒来、驱动力连发、普通拍。 */
function heartbeatKind(runtime) {
  if (!runtime) return null;
  if (runtime.burst) return 'burst';
  if (runtime.alarm) return 'alarm';
  if (String(runtime.runId || '').startsWith('heartbeat:manual:')) return 'manual';
  return 'slot';
}

/** 整份输出是不是一个带心跳合约栏位的 JSON 对象（允许 ```json 围栏）。 */
function looksLikeHeartbeatJson(text) {
  const body = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  if (!body.startsWith('{')) return false;
  let parsed;
  try { parsed = JSON.parse(body); } catch (_) { return false; }
  return Boolean(parsed) && typeof parsed === 'object' && !Array.isArray(parsed)
    && HEARTBEAT_CONTRACT_KEYS.some((key) => Object.hasOwn(parsed, key));
}

// 三路开关的运行态（只放内存）：每条车道自己的连续失败数、暂停原因、最近一次结局；被丢稿（撤回干净后交 API）的计数
function createLaneRuntime() {
  const lanes = {};
  for (const lane of LANES) lanes[lane] = { consecutiveFailures: 0, pausedReason: null, last: null, discarded: 0 };
  return lanes;
}

function laneOwner(state, lane) {
  if (lane === 'heartbeat') return state.heartbeatOwner === 'agy' ? 'agy' : 'api';
  if (lane === 'group') return state.groupOwner === 'agy' ? 'agy' : 'api';
  return state.owner === 'agy' ? 'agy' : 'api';
}

/** 这条车道此刻是不是真的走 agy：私聊是 agy、这条车道选了 agy、没被暂停。 */
function laneEffective(state, lanes, lane) {
  if (state.owner !== 'agy') return false;
  if (lane === 'dm') return true;
  return laneOwner(state, lane) === 'agy' && !lanes[lane].pausedReason;
}

// heartbeatBurst：连发拍走不走 agy 的开关（agyMain.heartbeat.burst），带进心跳车道那一块给面板看
function describeLanes(state, lanes, groupZones, heartbeatBurst = false) {
  const lane = (name, extra = {}) => ({
    owner: laneOwner(state, name),
    effective: laneEffective(state, lanes, name),
    ...extra,
    consecutiveFailures: lanes[name].consecutiveFailures,
    pausedReason: lanes[name].pausedReason || null,
    last: lanes[name].last ? { ...lanes[name].last } : null,
  });
  return {
    dm: { owner: laneOwner(state, 'dm'), effective: laneEffective(state, lanes, 'dm') },
    heartbeat: lane('heartbeat', { burst: heartbeatBurst === true }),
    group: lane('group', { supported: true, zones: groupZones.slice() }),
  };
}

/** 这一轮能不能交给 agy（原 AgyMainExecutor.eligibility）。心跳、群聊各走一路，私聊（含终端）在这里判。 */
function turnEligibility(input, gate) {
  const { context = {}, parts = [], autonomous = null, cachedContractInvalid = false } = input || {};
  if (gate.stopped) return { ok: false, reason: 'stopped' };
  if (gate.state.owner !== 'agy') return { ok: false, reason: 'owner-api' };
  // 心跳单独一路判，认心跳能力（heartbeatRuntime），不认 source 字符串
  if (heartbeatRuntime(context) || autonomous || context.source === 'heartbeat') return heartbeatEligibility(input, gate);
  // 群聊单独一路判
  if (context.isGroup) return groupEligibility(input, gate);
  const scope = gate.scope;
  let inScope = false;
  if (context.trustZone === 'dm' && scope.includes('dm')) {
    inScope = context.source === 'telegram' && !context.senderIsBot
      && Boolean(context.senderId) && gate.isOwner(context.senderId);
  } else if (context.trustZone === 'terminal' && scope.includes('terminal')) {
    inScope = true;
  }
  if (!inScope) return { ok: false, reason: 'out-of-scope' };
  if (context.responseContract && context.responseContract !== 'dm_natural_text_v1') return { ok: false, reason: 'contract' };
  if (cachedContractInvalid) return { ok: false, reason: 'correction-turn' };
  // 带图的轮也交给 agy（图跟着本轮那一条送）；图以外的附件照旧走 API
  const attachment = gate.attachmentVerdict(context, parts);
  if (attachment) return { ok: false, reason: attachment };
  if (gate.quotaCooling()) return { ok: false, reason: 'quota-cooldown' };
  if (gate.busyPaused()) return { ok: false, reason: 'agy-busy' };
  return { ok: true, reason: null };
}

/**
 * 心跳这一拍能不能交给 agy：私聊是 agy、心跳车道选了 agy、车道没暂停、工具接上了（心跳要靠工具写作品发信）、
 * 合约是心跳那份、不是返工轮、不在额度冷却、不在拥挤暂缓。驱动力连发缺省走 API；
 * 起 agyMain.heartbeat.burst 开着时，连发拍按上面同样的条件交给 agy（关着时原因仍是 'heartbeat-burst'，和以前逐字一样）。
 * 模型不可用、窗太小这两条和私聊一样，在 _firstDraftInner 里判。
 */
function heartbeatEligibility(input, gate) {
  const { context = {}, autonomous = null, cachedContractInvalid = false } = input || {};
  const runtime = heartbeatRuntime(context) || null;
  if (!runtime || (autonomous && autonomous !== runtime)) return { ok: false, reason: 'heartbeat' };
  // 心跳车道没选 agy：原因沿用以前的 'heartbeat'（关着时和以前逐字一样）
  if (gate.state.heartbeatOwner !== 'agy') return { ok: false, reason: 'heartbeat' };
  if (gate.lanes.heartbeat.pausedReason) return { ok: false, reason: 'heartbeat-paused' };
  if (runtime.burst && !gate.heartbeatBurst) return { ok: false, reason: 'heartbeat-burst' };
  if (!gate.toolsEnabled) return { ok: false, reason: 'heartbeat-tools-off' };
  if (context.responseContract && context.responseContract !== 'heartbeat_actions_v1') return { ok: false, reason: 'contract' };
  if (cachedContractInvalid) return { ok: false, reason: 'correction-turn' };
  if (gate.quotaCooling()) return { ok: false, reason: 'quota-cooldown' };
  if (gate.busyPaused()) return { ok: false, reason: 'agy-busy' };
  return { ok: true, reason: null };
}

/**
 * 群聊这一批能不能交给 agy：群聊车道选了 agy、没暂停；群在 agyMain.group.zones 里（缺省只有内部群）；
 * 合约是群回复那份；不是协议失约重写；这一批的图（原物区的图也是 parts 里的图）转得成 ACP 图块、没超上限，没有图以外的附件；
 * 手上有私聊记下的开窗材料（指纹、开窗只认它）；不在额度冷却、不在拥挤暂缓。
 * 模型不可用、窗太小这两条和私聊一样，在 _firstDraftInner 里判。
 */
function groupEligibility(input, gate) {
  const { context = {}, parts = [], cachedContractInvalid = false } = input || {};
  if (gate.state.groupOwner !== 'agy') return { ok: false, reason: 'group-api' };
  if (gate.lanes.group.pausedReason) return { ok: false, reason: 'group-paused' };
  if (!gate.groupZones.includes(context.trustZone)) return { ok: false, reason: 'group-zone' };
  if (context.responseContract !== 'tg_group_replies_v1') return { ok: false, reason: 'contract' };
  if (cachedContractInvalid) return { ok: false, reason: 'correction-turn' };
  // 带图的批（含原物区的原图）也交给 agy；图以外的附件照旧走 API
  const attachment = gate.attachmentVerdict(context, parts);
  if (attachment) return { ok: false, reason: attachment };
  if (!gate.windowInput) return { ok: false, reason: 'group-no-window-input' };
  if (gate.quotaCooling()) return { ok: false, reason: 'quota-cooldown' };
  if (gate.busyPaused()) return { ok: false, reason: 'agy-busy' };
  return { ok: true, reason: null };
}

/** 执行器 → 关卡视图（读执行器此刻的字段；时钟、附件判定、是不是本人都包成函数，用到时才调）。 */
function executorGate(ex) {
  return {
    stopped: ex.stopped,
    state: ex.state,
    scope: ex.config.scope,
    lanes: ex.lanes,
    toolsEnabled: ex.toolsConfig.enabled,
    heartbeatBurst: ex.heartbeatLaneConfig.burst === true,
    groupZones: ex.groupLaneConfig.zones,
    windowInput: ex.windowInput,
    isOwner: (senderId) => ex._isOwner(senderId),
    attachmentVerdict: (context, parts) => ex._attachmentVerdict(context, parts),
    quotaCooling: () => ex.connection.isQuotaCooling(ex.now()),
    busyPaused: () => ex.connection.isBusyPaused(ex.now()),
  };
}

/** 这一轮是不是「用户本人的私聊或终端」（与 _rememberWindowInput 同一个判断）。 */
function ownerScopeEntry(input, isOwner) {
  const ctx = input?.context || {};
  // 心跳拍（认心跳能力）也记，entry='heartbeat'
  if (heartbeatRuntime(ctx)) return 'heartbeat';
  if (input?.autonomous || ctx.source === 'heartbeat') return null;
  // 群聊批也记，entry='group'（只在群聊车道选了 agy 时记，见 _newRoundRecord）
  if (ctx.isGroup) return 'group';
  if (ctx.trustZone === 'dm' && ctx.source === 'telegram' && !ctx.senderIsBot && ctx.senderId
    && isOwner(ctx.senderId)) return 'dm';
  if (ctx.trustZone === 'terminal') return 'terminal';
  return null;
}

module.exports = {
  LANES,
  GROUP_ZONES,
  laneOf,
  heartbeatKind,
  looksLikeHeartbeatJson,
  createLaneRuntime,
  laneOwner,
  laneEffective,
  describeLanes,
  turnEligibility,
  executorGate,
  heartbeatEligibility,
  groupEligibility,
  ownerScopeEntry,
};

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

/*
 * agy-turn-compose.js —— 拼这一轮要送进窗里的文字：补课、记忆卡变化、动态块、提醒、原话，放不下时挪成前置资料段；
 * 撤回开着时给每条加本轮编号（从 agy-main-executor.js 原 _firstDraftInner 第 2 步、第 3 步开头拆出，行为不变）
 *
 * composeTurn(ex, turn)：turn 是这一轮的 AgyTurnRun（读 input、plan、hb、grp、userTextEarly、reminderEarly、userLabel）。
 *   读执行器的状态（上一轮没被采用的草稿、动态块散列）、rewindConfig、配置，调执行器的 _dynamicBlocks；心跳拍现取一次时钟尾巴。
 *   返回 { catchUp, snapshotDelta, dynamic, promptText, preface, limit, rewindCfg, imageBlocks, deltaLog }，不改任何状态。
 *   config.turnDelta 开着时：可用通信按栏只送变了的；群聊批的群规则送过同一版就换短提醒、
 *   这扇窗附过的图不再附（imageBlocks 是去重后真要附的图）。见 agy-turn-delta.js。
 * prepareSends(ex, composed)：把前置资料拆段、撤回开着时加编号行，定死每条要送的文字。返回 { prefaceTexts, promptText, sentHeads }。
 */

const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');
const handoff = require('../handoff/agy-handoff.js');
const delta = require('./agy-turn-delta.js');
const { promptHead } = require('./agy-rewind-client.js');
const { byteLength, splitForPrompts, prefaceSegmentText, SEGMENT_OVERHEAD_BYTES, REWIND_TAG_RESERVE_BYTES, rewindTagLine } = require('../handoff/agy-prompt-split.js');
const { groupPackagingMode } = require('../../../core/turn/group-packaging.js');

// 心跳拍上面的状态数据刚贴过整份通讯录（targets、personToChats），
// 新版现取那段只留会变的几样；旧版照旧整份。
function freshTailForWindow(tail, { packaging } = {}) {
  if (groupPackagingMode({ mode: packaging }) === 'legacy') return tail;
  const { clock, activity, deliverySummaries } = tail;
  return { clock, activity, deliverySummaries };
}

function composeTurn(ex, { input, plan, hb, grp, userTextEarly, reminderEarly, reminderBase = '', toolValueNote = '', imageBlocks: turnImages, userLabel, packaging }) {
  // 2. 组装本轮：补课（计划里已经算好）+ 记忆卡变化块 + 动态块 + 提醒 + 原话
  const catchUp = plan.catchUp;
  // 阶段 2：上一轮这扇窗里的草稿超时没被采用（窗没作废）：补课前面加一句说明，免得他以为那份草稿发出去了
  const abandoned = ex.state.abandonedDraft;
  const catchUpText = abandoned
    ? (abandoned.lane === 'heartbeat'
      ? `〔桥：你上一拍心跳（${abandoned.at}）在这扇窗里写的那份超时了，没有被采用；那一拍交的账是 API 那条线写的，`
        + `${catchUp.roundCount ? '在下面的补课里' : '这里没能补上'}。以补课里的为准，不要接着那份往下写。〕${catchUp.text ? `\n\n${catchUp.text}` : ''}`
      : abandoned.lane === 'group'
        ? `〔桥：你上一批群聊（${abandoned.at}）在这扇窗里写的那份超时了，没有被采用，群里没发它；那一批发进群的是 API 那条线写的，`
          + `${catchUp.roundCount ? '在下面的补课里' : '这里没能补上'}。以补课里的为准，不要接着那份往下写。〕${catchUp.text ? `\n\n${catchUp.text}` : ''}`
      : requirePersonaSection('agy').abandonedDmDraft(abandoned.at, catchUp))
    : catchUp.text;
  const snapshotDelta = handoff.diffSnapshotBlocks(input.compiledMemory || null, catchUp.newCursor);
  const dynamicBlocks = ex._dynamicBlocks(input);
  if (hb) {
    // 心跳拍：「可用通信」本来就是空的（心跳不走前台通信），「Hub 召回」在人类一天没说私聊时也是空的。
    // 这两块心跳拍不比、不更新 hash，免得和私聊来回抖（这一块现在是空的 ↔ 再发回来）
    delete dynamicBlocks['可用通信'];
    if (!String(dynamicBlocks['Hub 召回'] || '').trim()) delete dynamicBlocks['Hub 召回'];
  }
  // 群聊批：照心跳那版——车道故意不给的块（外群的手表）这一轮既不发、也不动它的 hash；
  // 「可用通信」群聊比私聊多一栏 heartbeatNote，换一个块名每批都送、不记 hash，私聊那份的 hash 不动（不和私聊来回抖）；
  // 「Hub 召回」按群分开召回，空的就不比。
  const GROUP_COMM_KEY = '可用通信（这一批群聊）';
  // 可用通信不进下面的整块比对，改由 agy-turn-delta 按栏比对（私聊、群聊都这样）
  const deltaCfg = ex.config.turnDelta || { enabled: false };
  const useDelta = deltaCfg.enabled === true && !hb;
  const commRaw = useDelta ? String(dynamicBlocks['可用通信'] || '') : '';
  if (useDelta) delete dynamicBlocks['可用通信'];
  if (grp) {
    const comm = dynamicBlocks['可用通信'];
    delete dynamicBlocks['可用通信'];
    if (!useDelta && String(comm || '').trim()) dynamicBlocks[GROUP_COMM_KEY] = comm;
    if (input.context?.trustZone !== 'family_group' || !String(dynamicBlocks['手表'] || '').trim()) delete dynamicBlocks['手表'];
    if (!String(dynamicBlocks['Hub 召回'] || '').trim()) delete dynamicBlocks['Hub 召回'];
  }
  const dynamicRaw = handoff.diffDynamicBlocks({
    blocks: dynamicBlocks,
    lastHashes: ex.state.lastDynamicHashes,
    alwaysSend: grp ? ['Hub 召回', GROUP_COMM_KEY] : ['Hub 召回'],
  });
  const keepOld = (hashes) => {
    const merged = { ...(ex.state.lastDynamicHashes || {}), ...hashes };
    delete merged[GROUP_COMM_KEY];
    return merged;
  };
  let dynamic = hb || grp ? { ...dynamicRaw, hashes: keepOld(dynamicRaw.hashes) } : dynamicRaw;
  let turnReminder = reminderEarly;
  let imageBlocks = Array.isArray(turnImages) ? turnImages : [];
  let deltaLog = null;
  if (useDelta) {
    const last = ex.state.lastDynamicHashes || {};
    const refreshEvery = deltaCfg.refreshEvery;
    const comm = delta.commDelta({ text: commRaw, last, refreshEvery });
    const updates = { [delta.COMM]: comm.hashes };
    const commName = grp ? GROUP_COMM_KEY : '可用通信';
    const dynamicText = [dynamic.text, comm.text ? `〔${commName}〕\n${comm.text}` : ''].filter(Boolean).join('\n\n');
    deltaLog = { comm: comm.mode };
    if (grp) {
      const rules = delta.groupRulesDelta({ reminder: reminderBase, last, refreshEvery });
      const images = delta.dedupeImages({ blocks: imageBlocks, last });
      updates[delta.RULES] = rules.hashes;
      updates[delta.IMG] = images.hashes;
      imageBlocks = images.blocks;
      turnReminder = [rules.text, toolValueNote, images.note].filter(Boolean).join('\n\n');
      Object.assign(deltaLog, { rules: rules.mode, images: `${images.blocks.length}/${images.total}` });
    }
    dynamic = { ...dynamic, text: dynamicText, hashes: delta.mergeDeltaHashes(dynamic.hashes, last, updates) };
  }
  // 心跳拍：拼本轮时现取一次时钟尾巴（refreshTail 同时记一笔 heartbeat_request_time），放在这一拍的资料最后
  let userText = userTextEarly;
  if (hb && typeof hb.refreshTail === 'function') {
    try {
      const tail = hb.refreshTail();
      if (tail) userText = `${userText}\n\n【送进这扇窗这一刻（桥现取）】\n${JSON.stringify(freshTailForWindow(tail, { packaging }))}`;
    } catch (error) { ex.log(`心跳拍现取时钟没成（不影响这一拍）：${diagnosticError(error)}`); }
  }
  const label = userLabel ? { userLabel } : {};
  const rewindCfg = ex.rewindConfig;
  // 阶段 3：撤回开着时，每条 prompt 最前面要加一行本轮编号（见下面 REWIND_TAG），先把这点字节留出来
  const limit = ex.config.maxPromptBytes - (rewindCfg.enabled ? REWIND_TAG_RESERVE_BYTES : 0);
  let promptText = handoff.composeTurnPrompt({
    catchUpText,
    snapshotDeltaText: snapshotDelta.text,
    dynamicText: dynamic.text,
    turnReminder,
    userText,
    ...label,
  });
  // 整条超限：补课和卡片更新（必要时连动态块）挪到前面单独送，最后一条只留动态块、提醒和原话
  let preface = '';
  if (byteLength(promptText) > limit) {
    const withDynamic = handoff.composeTurnPrompt({ dynamicText: dynamic.text, turnReminder, userText, ...label });
    if (byteLength(withDynamic) <= limit) {
      preface = [catchUpText, snapshotDelta.text].filter(Boolean).join('\n\n');
      promptText = withDynamic;
    } else {
      preface = [catchUpText, snapshotDelta.text, dynamic.text].filter(Boolean).join('\n\n');
      promptText = handoff.composeTurnPrompt({ turnReminder, userText, ...label });
    }
  }
  return { catchUp, snapshotDelta, dynamic, promptText, preface, limit, rewindCfg, imageBlocks, deltaLog };
}

function prepareSends(ex, { preface, promptText, limit, rewindCfg }) {
  // 3. 送 agy：先送前置资料（只要「收到」），再送本轮
  // 阶段 3：每条要送的文字先定死。被拒撤回后重抽时原样重发这几条，一个字不变（不加「上一稿作废」之类的话）
  let prefaceTexts = preface
    ? splitForPrompts(preface, limit - SEGMENT_OVERHEAD_BYTES).map((seg, i, all) => prefaceSegmentText(seg, i, all.length))
    : [];
  // 撤回开着时：每条 prompt 最前面加一行「⟦桥·<本轮随机编号>·第几条/共几条⟧」。
  // agy 的撤回列表只显示每条 prompt 开头的十几个字，而桥资料的开头每条都一样；不加这行，小帮手认不出哪几条是这一轮的。
  if (rewindCfg.enabled) {
    const tag = ex.randomTag();
    const total = prefaceTexts.length + 1;
    prefaceTexts = prefaceTexts.map((seg, i) => `${rewindTagLine(tag, i + 1, total)}\n${seg}`);
    promptText = `${rewindTagLine(tag, total, total)}\n${promptText}`;
  }
  // 交给撤回小帮手认位置用：这一轮按发送顺序送进窗里的每条 prompt 的开头
  const sentHeads = [...prefaceTexts, promptText].map(promptHead);
  return { prefaceTexts, promptText, sentHeads };
}

module.exports = { composeTurn, prepareSends };

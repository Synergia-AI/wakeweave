// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

/*
 * agy-handoff.js —— agy 常驻会话的交接包、补课增量、换窗判断、状态落盘
 *
 * 背景：引擎仍是唯一的历史持有者；用户的私聊轮可以交给一个常驻的 agy 会话出第一稿。
 * agy 那边的上下文只是引擎历史的缓存：开窗时一次性交接「记忆卡快照 + 最近原文」，
 * 之后每轮只送新长出来的轮（补课）、变了的卡片块和变了的动态块，用量到阈值就换一扇新窗。
 *
 * 这一包是纯逻辑 + 少量文件读写，不碰任何现有文件，不调模型。
 *
 * 渲染原则：agy 看到的每一轮，必须和 API 上下文里同一轮一模一样。现有渲染函数
 * renderAssistantForContext 在 openrouter-client.js 里没有导出，所以这里不自带渲染，
 * 由调用方注入 renderRound(round)。推荐的注入写法（集成方在 openrouter-client.js 里写）：
 *   renderRound = (round) => roundContextMessages(round, renderLegacyGroupUserForContext,
 *     renderAssistantForContext, { labelPrivateRounds: false })
 * 返回值既可以是 roundContextMessages 的消息数组 [{role, content}]（心跳轮只有一条 assistant），
 * 也可以是 { user, assistant }（user 为 null 表示这一轮没有 user 侧）。
 *
 * 一轮的稳定身份（roundKey）= ts + 规范化 causalIds：
 *   - ts 在 appendTurn 里只生成一次（同一个 turnAt 同时写进逐字档的 at 和 active 的 ts），
 *     更正（correctTurn 用 ...current 展开）和折叠（rounds.slice）都不改它；
 *   - causalIds 按 conversation-history.js 的 _causalKey 规范化（去重、排序、用 | 连）；
 *   - 只用 causalIds 不够：回退（turn_rewind）会把 causalIds 从因果索引里删掉，
 *     同一组 causalIds 之后可以再写一条新 turn，两条只差 ts。
 */

const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');
const { BRIDGE_BEGIN, DEFAULT_USER_LABEL } = requirePersonaSection('agy');
const { roundKey, causalKeyOf, renderRoundText, joinRounds, safeEstimator } = require('./agy-handoff-rounds.js');
const { makeCursor, advanceCursor, buildCatchUp, CURSOR_VERSION } = require('./agy-handoff-cursor.js');
const { diffSnapshotBlocks, diffDynamicBlocks } = require('./agy-handoff-deltas.js');
const { readOlderTurns, readOlderTurnsAsync } = require('./agy-handoff-reader.js');
const { loadState, saveState, defaultState, STATE_SCHEMA_VERSION, MODEL_ID_RE } = require('./agy-handoff-state.js');

// ── 每轮的 prompt ─────────────────────────────────────────────────────────

const BRIDGE_END = '⟦桥资料·结束⟧';

/**
 * 拼成一条发给 agy 的文字：桥资料（补课、卡片增量、动态块、本轮提示）包在明确的边界里，
 * 本轮的原话放在最后，一个字不改。心跳轮传 userLabel 说明这不是用户的话。
 * 总是返回字符串。userText 应传字符串（ask() 里的 userTextForHistory 那一份）；
 * 若误传内容块数组，只拼文字部分，图片要由调用方作为 ACP 内容块另行附上。
 * turnReminder 放在桥资料的结束标记之前，让末尾的用户原话与格式提示分开。
 */
function composeTurnPrompt({
  catchUpText = '',
  snapshotDeltaText = '',
  dynamicText = '',
  turnReminder = '',
  userText = '',
  userLabel = DEFAULT_USER_LABEL,
} = {}) {
  const sections = [catchUpText, snapshotDeltaText, dynamicText, turnReminder]
    .map((value) => (value == null ? '' : String(value).trim()))
    .filter(Boolean);
  let original = '';
  if (Array.isArray(userText)) {
    original = userText
      .map((part) => (typeof part === 'string' ? part : part?.type === 'text' ? String(part.text || '') : null))
      .filter((part) => part !== null)
      .join('\n');
  } else {
    original = userText == null ? '' : String(userText);
  }
  const head = sections.length ? `${BRIDGE_BEGIN}\n\n${sections.join('\n\n')}\n\n${BRIDGE_END}\n\n` : '';
  return `${head}${userLabel}\n${original}`;
}

// ── 交接包 ────────────────────────────────────────────────────────────────

function handoffIntro() {
  const names = requirePersonaSection('names');
  return `〔开窗交接 · 桥自动生成，不是 ${names.owner} 说的话〕\n`
    + requirePersonaSection('agy').HANDOFF_CONTINUITY_NOTE
    + '读完只回「收到」两个字，不用复述，也不用回应里面的任何一句。';
}

/**
 * 开窗交接包。内容顺序：说明 → 记忆卡快照全文 →「还欠着」等慢变块 → 原文由旧到新。
 * 原文 = 全部 active rounds（无论多大都整段带上），再从 olderTurns 由新往旧补，
 * 直到原文合计约 rawTokenTarget。olderTurns 按由旧到新排（readOlderTurns 的输出顺序）。
 * memoryText 可选：调用方若已拼好 API 那一份 memoryBlock 的记忆部分，传它就原样用它，否则用快照 text。
 * 返回 { text, cursor, stats, ok, reason, warnings }。active 轮渲染失败时 ok:false（不交接半截的包）。
 */
function buildHandoffPackage({
  memorySnapshot = null,
  memoryText = null,
  followupText = '',
  activeRounds = [],
  olderTurns = [],
  renderRound,
  estimateTokens,
  rawTokenTarget = 100000,
  at = new Date().toISOString(),
} = {}) {
  const estimate = safeEstimator(estimateTokens);
  const warnings = [];
  try {
    if (typeof renderRound !== 'function') {
      return { ok: false, reason: 'render-missing', text: '', cursor: null, stats: null, warnings };
    }
    const rounds = Array.isArray(activeRounds) ? activeRounds : [];
    const activeTexts = [];
    let activeTokens = 0;
    for (const round of rounds) {
      const rendered = renderRoundText(round, renderRound);
      if (!rendered.ok) return { ok: false, reason: `render-failed: ${rendered.error}`, text: '', cursor: null, stats: null, warnings };
      activeTexts.push(rendered.text);
      activeTokens += estimate(rendered.text);
    }
    // 从更早的逐字档往前补：由新到旧挑，挑完再翻回由旧到新。
    const activeKeys = new Set(rounds.map((round) => roundKey(round)));
    const older = Array.isArray(olderTurns) ? olderTurns : [];
    const olderPicked = [];
    let olderTokens = 0;
    for (let i = older.length - 1; i >= 0; i -= 1) {
      if (activeTokens + olderTokens >= rawTokenTarget) break;
      const round = older[i];
      if (activeKeys.has(roundKey(round))) continue; // 防御：同一轮不交两遍
      const rendered = renderRoundText(round, renderRound);
      if (!rendered.ok) {
        warnings.push(`older-render-failed: ${rendered.error}`);
        break; // 更早的轮必须连续，缺一轮就不再往前补
      }
      olderPicked.push(rendered.text);
      olderTokens += estimate(rendered.text);
    }
    olderPicked.reverse();

    const snapshotText = typeof memoryText === 'string' && memoryText.trim()
      ? memoryText
      : (typeof memorySnapshot?.text === 'string' ? memorySnapshot.text : '');
    if (!snapshotText.trim()) warnings.push('memory-snapshot-empty');
    const followup = followupText == null ? '' : String(followupText).trim();
    const allRoundTexts = [...olderPicked, ...activeTexts];

    const intro = handoffIntro();
    const sections = [intro];
    if (snapshotText.trim()) sections.push(`〔你的记忆卡（此刻的快照全文）〕\n${snapshotText.trim()}`);
    if (followup) sections.push(`〔慢变的账（还欠着、长期约定等）〕\n${followup}`);
    if (allRoundTexts.length) {
      sections.push(`〔你最近的原话，由旧到新，共 ${allRoundTexts.length} 轮`
        + `${olderPicked.length ? `（前 ${olderPicked.length} 轮已经折进上面的卡里，这里给原文）` : ''}〕\n`
        + joinRounds(allRoundTexts));
    }
    sections.push('〔交接完。只回「收到」。〕');
    const text = sections.join('\n\n');

    const built = makeCursor({ activeRounds: rounds, renderRound, memorySnapshot, at });
    if (!built.ok) return { ok: false, reason: built.reason, text: '', cursor: null, stats: null, warnings };
    const stats = {
      totalChars: text.length,
      totalTokens: estimate(text),
      introChars: intro.length,
      memoryChars: snapshotText.length,
      memoryTokens: snapshotText ? estimate(snapshotText) : 0,
      followupChars: followup.length,
      followupTokens: followup ? estimate(followup) : 0,
      activeRoundCount: activeTexts.length,
      activeChars: activeTexts.reduce((sum, value) => sum + value.length, 0),
      activeTokens,
      olderRoundCount: olderPicked.length,
      olderChars: olderPicked.reduce((sum, value) => sum + value.length, 0),
      olderTokens,
      rawTokens: activeTokens + olderTokens,
      rawTokenTarget,
    };
    return { ok: true, reason: null, text, cursor: built.cursor, stats, warnings };
  } catch (error) {
    return { ok: false, reason: `handoff-error: ${diagnosticError(error)}`, text: '', cursor: null, stats: null, warnings };
  }
}

// ── 换窗判断 ─────────────────────────────────────────────────────────────

/**
 * 
 *   到 contextSize × hardRatio → 换，不可拖（人类在说话也换）
 *   脏 → 换，可拖
 *   用量比上一轮明显变小（agy 自己压缩了）→ 换，可拖
 *   到 softLimit → 换，可拖
 * ownerActiveRecently 为真时，可拖的先不换（reseed:false, deferred:true）。
 * 「明显变小」= 比上一轮少了 shrinkRatio 以上，且绝对值至少 shrinkMinTokens。
 */
function shouldReseed({
  contextUsed,
  contextSize,
  softLimit = 500000,
  hardRatio = 0.7,
  ownerActiveRecently = false,
  dirty = false,
  previousContextUsed,
  shrinkRatio = 0.2,
  shrinkMinTokens = 4096,
} = {}) {
  const used = Number(contextUsed);
  const sizeValue = Number(contextSize);
  const prev = Number(previousContextUsed);
  const usedKnown = Number.isFinite(used) && used >= 0;
  const sizeKnown = Number.isFinite(sizeValue) && sizeValue > 0;
  const prevKnown = Number.isFinite(prev) && prev > 0;
  if (usedKnown && sizeKnown && used >= sizeValue * hardRatio) {
    return { reseed: true, deferrable: false, deferred: false, reason: 'hard-limit' };
  }
  let reason = null;
  if (dirty) reason = 'dirty';
  else if (usedKnown && prevKnown && used < prev && (prev - used) >= Math.max(shrinkMinTokens, prev * shrinkRatio)) reason = 'agy-compacted';
  else if (usedKnown && used >= Number(softLimit)) reason = 'soft-limit';
  if (!reason) return { reseed: false, deferrable: false, deferred: false, reason: null };
  if (ownerActiveRecently) return { reseed: false, deferrable: true, deferred: true, reason };
  return { reseed: true, deferrable: true, deferred: false, reason };
}

module.exports = {
  // 身份与渲染
  roundKey,
  causalKeyOf,
  renderRoundText,
  // 交接、补课、游标
  buildHandoffPackage,
  readOlderTurns,
  readOlderTurnsAsync,
  makeCursor,
  advanceCursor,
  buildCatchUp,
  // 增量
  diffSnapshotBlocks,
  diffDynamicBlocks,
  composeTurnPrompt,
  // 换窗与状态
  shouldReseed,
  loadState,
  saveState,
  defaultState,
  // 常量（给测试与集成方）
  STATE_SCHEMA_VERSION,
  CURSOR_VERSION,
  BRIDGE_BEGIN,
  BRIDGE_END,
  DEFAULT_USER_LABEL,
  MODEL_ID_RE,
};

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const { renderRoundText, roundKey, joinRounds, safeEstimator } = require('./agy-handoff-rounds.js');
const { snapshotBlocks, snapshotHashMap } = require('./agy-handoff-deltas.js');

const CURSOR_VERSION = 1;

// ── 游标 ──────────────────────────────────────────────────────────────────

/**
 * 游标记的是「agy 此刻已经知道的 active 轮」：每轮的 key 和渲染指纹，按顺序。
 * 补课时拿它和当下的 active rounds 对：折叠只会从前面整段删掉（允许），
 * 中间少了一轮＝回退，同一轮指纹变了＝更正，游标那一轮不见了＝被折叠走或回退。
 */
function makeCursor({
  activeRounds = [],
  renderRound,
  memorySnapshot = null,
  snapshotBlockHashes = null,
  snapshotContentSha256 = null,
  at = new Date().toISOString(),
} = {}) {
  const rounds = Array.isArray(activeRounds) ? activeRounds : [];
  const seen = [];
  for (const round of rounds) {
    const key = roundKey(round);
    const rendered = renderRoundText(round, renderRound);
    if (!key || !rendered.ok) {
      return { ok: false, cursor: null, reason: `无法给这一轮建游标：${rendered.error || '缺少身份'}` };
    }
    seen.push({ k: key, h: rendered.hash });
  }
  let blockHashes = snapshotBlockHashes && typeof snapshotBlockHashes === 'object' ? { ...snapshotBlockHashes } : {};
  let contentSha = snapshotContentSha256 || null;
  if (memorySnapshot) {
    const parsed = snapshotBlocks(memorySnapshot);
    blockHashes = snapshotHashMap(parsed);
    contentSha = parsed.contentSha256;
  }
  const last = rounds.length ? rounds[rounds.length - 1] : null;
  return {
    ok: true,
    cursor: {
      version: CURSOR_VERSION,
      lastRoundKey: last ? roundKey(last) : null,
      lastRoundTs: last?.ts || null,
      seen,
      snapshotBlockHashes: blockHashes,
      snapshotContentSha256: contentSha,
      at,
    },
  };
}

function isValidCursor(cursor) {
  if (!cursor || typeof cursor !== 'object' || cursor.version !== CURSOR_VERSION) return false;
  if (!Array.isArray(cursor.seen)) return false;
  if (!cursor.seen.every((item) => item && typeof item.k === 'string' && typeof item.h === 'string')) return false;
  if (cursor.lastRoundKey !== null && typeof cursor.lastRoundKey !== 'string') return false;
  if (cursor.seen.length && cursor.seen[cursor.seen.length - 1].k !== cursor.lastRoundKey) return false;
  if (!cursor.seen.length && cursor.lastRoundKey !== null) return false;
  return true;
}

/**
 * 对照游标检查 active rounds 里游标及以前的部分。
 * 返回 { ok, cursorIndex, reason }；cursorIndex 是游标那一轮在 activeRounds 里的下标（-1 表示游标为空、从头补）。
 */
function verifyPrefix(activeRounds, cursor, renderRound, { allowEmptyCursorTail = false } = {}) {
  if (!isValidCursor(cursor)) return { ok: false, reason: 'cursor-invalid' };
  const keys = activeRounds.map((round) => roundKey(round));
  if (cursor.lastRoundKey === null) {
    // 交接时 active 是空的（比如刚 reset）。空游标认不出「之后长出来的轮有没有又被折叠走」，
    // 所以补课时只接受 active 也还是空的；有轮了就换窗。agy 自己那一轮写进历史后，
    // advanceCursor 带 expectedRoundKeys 可以从空游标接上（allowEmptyCursorTail）。
    if (keys.length && !allowEmptyCursorTail) return { ok: false, reason: 'empty-cursor-with-rounds' };
    return { ok: true, cursorIndex: -1 };
  }
  const cursorIndex = keys.lastIndexOf(cursor.lastRoundKey);
  if (cursorIndex < 0) {
    const oldestTs = activeRounds[0]?.ts;
    const folded = cursor.lastRoundTs && oldestTs && String(oldestTs) > String(cursor.lastRoundTs);
    return {
      ok: false,
      reason: folded ? 'cursor-round-folded' : 'cursor-round-missing',
    };
  }
  // 游标那一轮及以前，必须是 seen 的一个后缀（前面被折叠走的那段允许缺）。
  const prefixLength = cursorIndex + 1;
  if (prefixLength > cursor.seen.length) return { ok: false, reason: 'unknown-round-before-cursor' };
  const offset = cursor.seen.length - prefixLength;
  for (let i = 0; i < prefixLength; i += 1) {
    const expected = cursor.seen[offset + i];
    if (keys[i] !== expected.k) {
      // seen 里有、active 里却在中间没了 → 回退；顺序对不上也一律当回退处理
      const stillThere = keys.slice(0, prefixLength).includes(expected.k);
      return { ok: false, reason: stillThere ? 'round-order-changed' : 'round-rewound-before-cursor' };
    }
    const rendered = renderRoundText(activeRounds[i], renderRound);
    if (!rendered.ok) return { ok: false, reason: `render-failed: ${rendered.error}` };
    if (rendered.hash !== expected.h) return { ok: false, reason: 'round-corrected-before-cursor' };
  }
  return { ok: true, cursorIndex };
}

/**
 * agy 的这一轮写进历史之后推游标：只接受「游标之后正好多出 expectedRoundKeys 这些轮」。
 * 对不上（中间混进了别的轮、游标前面变了）就返回 ok:false，调用方应把会话标脏。
 */
function advanceCursor({ cursor, activeRounds = [], renderRound, expectedRoundKeys = null, at } = {}) {
  try {
    const rounds = Array.isArray(activeRounds) ? activeRounds : [];
    const check = verifyPrefix(rounds, cursor, renderRound, {
      allowEmptyCursorTail: Array.isArray(expectedRoundKeys),
    });
    if (!check.ok) return { ok: false, cursor, reason: check.reason };
    const tail = rounds.slice(check.cursorIndex + 1);
    if (Array.isArray(expectedRoundKeys)) {
      const tailKeys = tail.map((round) => roundKey(round));
      if (tailKeys.length !== expectedRoundKeys.length
        || tailKeys.some((key, index) => key !== expectedRoundKeys[index])) {
        return { ok: false, cursor, reason: 'unexpected-rounds-after-cursor' };
      }
    }
    const seen = cursor.seen.slice(Math.max(0, cursor.seen.length - (check.cursorIndex + 1)));
    for (const round of tail) {
      const rendered = renderRoundText(round, renderRound);
      if (!rendered.ok) return { ok: false, cursor, reason: `render-failed: ${rendered.error}` };
      seen.push({ k: roundKey(round), h: rendered.hash });
    }
    const last = rounds.length ? rounds[rounds.length - 1] : null;
    return {
      ok: true,
      cursor: {
        ...cursor,
        lastRoundKey: last ? roundKey(last) : null,
        lastRoundTs: last?.ts || null,
        seen,
        at: at || new Date().toISOString(),
      },
    };
  } catch (error) {
    return { ok: false, cursor, reason: `advance-error: ${diagnosticError(error)}` };
  }
}

// ── 补课 ──────────────────────────────────────────────────────────────────

/**
 * 游标之后新长出来的轮，按同一渲染方式拼成补课段。
 * 返回 { text, newCursor, roundCount, tokens, needsReseed, reason }。
 * needsReseed 时 text 为空、newCursor 原样返回，调用方应在这一轮先换窗（或这一轮退 API）。
 */
function buildCatchUp({
  activeRounds = [],
  cursor,
  renderRound,
  estimateTokens,
  maxCatchUpTokens = 200000,
} = {}) {
  const estimate = safeEstimator(estimateTokens);
  const fail = (reason) => ({ text: '', newCursor: cursor || null, roundCount: 0, tokens: 0, needsReseed: true, reason });
  try {
    if (typeof renderRound !== 'function') return fail('render-missing');
    if (!cursor) return fail('no-cursor');
    const rounds = Array.isArray(activeRounds) ? activeRounds : [];
    const check = verifyPrefix(rounds, cursor, renderRound);
    if (!check.ok) return fail(check.reason);
    const fresh = rounds.slice(check.cursorIndex + 1);
    const texts = [];
    const newSeen = cursor.seen.slice(Math.max(0, cursor.seen.length - (check.cursorIndex + 1)));
    let tokens = 0;
    for (const round of fresh) {
      const rendered = renderRoundText(round, renderRound);
      if (!rendered.ok) return fail(`render-failed: ${rendered.error}`);
      texts.push(rendered.text);
      tokens += estimate(rendered.text);
      newSeen.push({ k: roundKey(round), h: rendered.hash });
    }
    if (tokens > maxCatchUpTokens) return fail('catch-up-too-large');
    const last = rounds.length ? rounds[rounds.length - 1] : null;
    const newCursor = {
      ...cursor,
      lastRoundKey: last ? roundKey(last) : null,
      lastRoundTs: last?.ts || null,
      seen: newSeen,
      at: new Date().toISOString(),
    };
    const text = texts.length
      ? `〔补课：上次你在这里说话之后，同一条历史里新长出来的 ${texts.length} 轮，`
        + '按时间由旧到新。群聊、心跳里的那些是你自己在别处说过、做过的〕\n'
        + joinRounds(texts)
      : '';
    return { text, newCursor, roundCount: texts.length, tokens, needsReseed: false, reason: null };
  } catch (error) {
    return fail(`catch-up-error: ${diagnosticError(error)}`);
  }
}

module.exports = { makeCursor, advanceCursor, buildCatchUp, isValidCursor, CURSOR_VERSION };

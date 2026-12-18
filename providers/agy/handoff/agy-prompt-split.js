// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/*
 * agy-prompt-split.js —— 单条 prompt 的字节上限与拆段（从 agy-main-executor.js 拆出，行为不变）
 *
 * 真机 agy 单条 prompt 超过约 19 万字节就被静默截断，所以任何一条发给 agy 的文字都按 maxPromptBytes 拆段：
 * 交接包分段送、本轮放不下的补课和卡片更新挪成前置资料段。这里只有纯函数：输入文字和字节预算，输出段落和段头段尾。
 * 撤回开着时每条 prompt 开头那一行本轮编号（rewindTagLine）也在这里，它要先从字节预算里扣出来。
 * 没有状态。
 */

const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');
const handoff = require('./agy-handoff.js');

// 拼段头段尾预留的字节（段头带中文说明，几百字节就够）
const SEGMENT_OVERHEAD_BYTES = 1024;
// 撤回开着时每条 prompt 开头的那一行编号，和给它留的字节
const REWIND_TAG_RESERVE_BYTES = 64;
const rewindTagLine = (tag, index, total) => `⟦桥·${tag}·${index}/${total}⟧`;

// ── prompt 大小上限：拆段 ───────────────────────────────────────────────

function byteLength(text) {
  return Buffer.byteLength(String(text || ''), 'utf8');
}

// 在 UTF-8 字符边界上，取 text 开头不超过 maxBytes 字节的最长前缀（按字符计的长度）
function prefixWithinBytes(text, maxBytes) {
  let bytes = 0;
  let index = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > maxBytes) break;
    bytes += size;
    index += char.length;
  }
  return index;
}

// 在 text 里找切点：位置 p 之前是 separator（切在 separator 之后），之后满足 lookahead。
function splitKeep(text, re) {
  const out = [];
  let last = 0;
  for (const match of text.matchAll(re)) {
    const at = match.index + match[0].length;
    if (at > last && at < text.length) {
      out.push(text.slice(last, at));
      last = at;
    }
  }
  out.push(text.slice(last));
  return out.filter((piece) => piece.length);
}

/**
 * 把 text 拆成若干段，每段正文不超过 budgetBytes 字节；各段正文按顺序拼回去与 text 逐字相同。
 * 切点优先级：一轮/一节的开头（\n\n 后面跟 ⟦一轮⟧、〔、【）→ 段落（\n\n）→ 行（\n）→ 字符边界硬切。
 * 一轮（或一节）被切成两半时，切口两侧的段标 cutAfter / cutBefore，由调用方在段头段尾写明。
 * 返回 [{ body, cutBefore, cutAfter }]。
 */
function splitForPrompts(text, budgetBytes) {
  const value = String(text || '');
  if (byteLength(value) <= budgetBytes) return [{ body: value, cutBefore: false, cutAfter: false }];
  // 一级单元：一轮、一节、一张卡
  const units = splitKeep(value, /\n\n(?=⟦一轮⟧|〔|【)/gu);
  // 太大的单元往下拆，记下哪些小块是从同一个单元里切出来的
  const pieces = []; // { text, unit }
  units.forEach((unit, unitIndex) => {
    if (byteLength(unit) <= budgetBytes) { pieces.push({ text: unit, unit: unitIndex }); return; }
    for (const para of splitKeep(unit, /\n\n/gu)) {
      if (byteLength(para) <= budgetBytes) { pieces.push({ text: para, unit: unitIndex }); continue; }
      for (const line of splitKeep(para, /\n/gu)) {
        let rest = line;
        while (byteLength(rest) > budgetBytes) {
          const cut = Math.max(1, prefixWithinBytes(rest, budgetBytes));
          pieces.push({ text: rest.slice(0, cut), unit: unitIndex });
          rest = rest.slice(cut);
        }
        if (rest) pieces.push({ text: rest, unit: unitIndex });
      }
    }
  });
  // 贪心装段
  const segments = [];
  let current = null;
  for (const piece of pieces) {
    const size = byteLength(piece.text);
    if (current && current.bytes + size <= budgetBytes) {
      current.body += piece.text;
      current.bytes += size;
      current.lastUnit = piece.unit;
      continue;
    }
    if (current) segments.push(current);
    current = { body: piece.text, bytes: size, firstUnit: piece.unit, lastUnit: piece.unit };
  }
  if (current) segments.push(current);
  return segments.map((segment, index) => {
    const next = segments[index + 1];
    const cutAfter = Boolean(next && next.firstUnit === segment.lastUnit);
    const prev = segments[index - 1];
    const cutBefore = Boolean(prev && prev.lastUnit === segment.firstUnit);
    return { body: segment.body, cutBefore, cutAfter };
  });
}

function handoffSegmentText(segment, index, total) {
  const i = index + 1;
  const last = i === total;
  const head = requirePersonaSection('agy').handoffSegmentOrigin(i, total)
    + (last ? '这是最后一段，读完按交接里说的只回「收到」。' : `全部收完再统一确认；这一段现在只回「收到 ${i}/${total}」。`)
    + (segment.cutBefore ? '这一段接着上一段切开的地方往下，上一段没完。' : '') + '〕\n\n';
  const tail = (segment.cutAfter ? '\n\n〔这一段在一轮（或一节）当中切开了，没完，下一段接着。〕' : '')
    + (last ? `\n\n〔交接全部结束，一共 ${total} 段。〕` : '');
  return head + segment.body + tail;
}

function prefaceSegmentText(segment, index, total) {
  const i = index + 1;
  const head = `${handoff.BRIDGE_BEGIN}\n〔本轮的前置资料·第 ${i}/${total} 段：补课和记忆卡更新太长，先单独送；`
    + requirePersonaSection('agy').PREFACE_SEGMENT_ORIGIN
    + (segment.cutBefore ? '这一段接着上一段切开的地方往下。' : '') + '〕\n\n';
  const tail = (segment.cutAfter ? '\n\n〔这一段在一轮当中切开了，没完，下一段接着。〕' : '') + `\n\n${handoff.BRIDGE_END}`;
  return head + segment.body + tail;
}

module.exports = {
  byteLength,
  prefixWithinBytes,
  splitForPrompts,
  handoffSegmentText,
  prefaceSegmentText,
  SEGMENT_OVERHEAD_BYTES,
  REWIND_TAG_RESERVE_BYTES,
  rewindTagLine,
};

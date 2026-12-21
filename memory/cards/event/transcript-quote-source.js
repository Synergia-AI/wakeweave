// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');

// 事件卡将模型选材与逐字证据的确定性取回分开，确保摘要不能冒充原话。
//
// 事件卡要求「逐字关键原话 + msgRef + 精确时间线」，但折叠摘要里被压掉的原话
// 长不回来——拿摘要当料却要求逐字引语，模型只能不写/拿摘要句冒充/补造，
// 第三种正是长期记忆最不能发生的。本模块把两层彻底分开：
//   · 折叠摘要只负责发现事件、圈定候选时间范围（上游做）；
//   · 逐字引语与 msgRef 由这里**确定性取回**：按 span 从 transcript.jsonl 拿
// 轮次记录。记录保留时间、参与者与消息编号，只追加。
//   · 写卡后 verifyCardQuotes 逐字校验：卡里引号内容必须 ∈ 取回集合，
// 校验失败则退回卡片，避免不可靠引语写入长期记忆。
//   · span 内取不到 → 上游必须把卡标「无逐字证据」并禁止引号内容。
//
// 只读模块：不写任何文件；transcript 是 append-only 逐字底座，永不改动。

const fs = require('node:fs');
const { createTranscriptEvidenceIndex } = require('./transcript-evidence-index');

const evidenceIndex = createTranscriptEvidenceIndex();

// 引号段长度下限：短于此的引文不做逐字校验（「好」「嗯」这类常用词会误伤）。
// 校验对象是「关键原话」级别的引语——8 个字符起步。
const MIN_VERIFIABLE_QUOTE_CHARS = 8;

// 流式读 transcript（生产 28k+ 行、还在长；一次 readFileSync 也可行，但这里
// 顺手做成流式，全史追溯按月扫也用它，不给 worker 添整读的新债）。
async function collectQuoteEvidence({
  transcriptFile,
  startAt,
  endAt,
  spans = null,
  chatIds = null, // 可选：只留这些 chat 的轮次
} = {}) {
  if (!transcriptFile || !fs.existsSync(transcriptFile)) {
    return { turns: [], complete: false, reason: 'transcript_missing' };
  }
  const ranges = Array.isArray(spans)
    ? spans.map((span) => ({ from: String(span?.startAt || ''), to: String(span?.endAt || '') }))
    : [{ from: String(startAt || ''), to: String(endAt || '') }];
  if (!ranges.length || ranges.some(({ from, to }) => !from || !to || from > to)) {
    return { turns: [], complete: false, reason: 'span_missing' };
  }
  const wanted = chatIds ? new Set(chatIds.map(String)) : null;
  const turns = evidenceIndex.read(transcriptFile, ranges, wanted);
  return { turns, complete: true, reason: null };
}

// 把取回的轮次渲染成写卡材料里的「逐字证据段」。msgRef 用 at+chatId+messageId
// 三元组——人类要查任何一句都能顺着回到 transcript 原行。
function renderQuoteEvidence(turns, { maxChars = 60_000 } = {}) {
  const parts = [];
  let used = 0;
  let truncated = false;
  for (const turn of turns) {
    const ref = `msgRef=${turn.at}|chat=${turn.chatId ?? '-'}|msg=${turn.sourceMessageId ?? '-'}`;
    const block = turn.initiator === 'engine'
      ? requirePersonaSection('memory').autonomousQuote(requirePersonaSection('names'), ref, turn)
      : `【${ref}】\n输入：${turn.user}\n回应：${turn.assistant}`;
    if (used + block.length > maxChars) { truncated = true; break; }
    parts.push(block);
    used += block.length + 2;
  }
  return { text: parts.join('\n\n'), truncated, turnCount: parts.length };
}

// 从卡正文提取待校验引文：中文直角/弯引号与单行 ASCII 双引号，长度 ≥ 下限。
function extractCardQuotes(cardText) {
  const text = String(cardText || '');
  const out = [];
  for (const m of text.matchAll(/「([^」]+)」|『([^』]+)』|“([^”]+)”|"([^"\n]+)"/g)) {
    const q = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? '').trim();
    if (q.length >= MIN_VERIFIABLE_QUOTE_CHARS) out.push(q);
  }
  return out;
}

// 逐字校验：卡里每条引文必须是取回证据（user/assistant 任一正文）的连续子串。
// 空白差异不豁免、简写不豁免——引号就是逐字承诺，写不逐字就别加引号。
function verifyCardQuotes(cardText, turns) {
  const texts = turns.flatMap((t) => [String(t.user || ''), String(t.assistant || '')]);
  const violations = [];
  for (const quote of extractCardQuotes(cardText)) {
    if (!texts.some((text) => text.includes(quote))) violations.push(quote);
  }
  return { ok: violations.length === 0, violations };
}

// 引文逐字存在，不代表卡上写的 msgRef 真指向那一轮。
// 只接受取回层实际渲染过的三元组；不让模型自造 msg# 等近似格式冒充可回查证据。
function verifyCardQuoteRefs(cardText, turns, { inputNames = [], assistantNames = [] } = {}) {
  const section = String(cardText || '').split('**关键原话**')[1];
  if (section === undefined) return { ok: false, violations: ['missing-key-quotes-section'] };
  const lines = section.split('\n').filter((line) => /^\s*[-*]\s+/.test(line));
  if (!lines.length) return { ok: false, violations: ['empty-key-quotes-section'] };
  const refs = (turns || []).map((turn) => ({
    tag: `msgRef=${turn.at}|chat=${turn.chatId ?? '-'}|msg=${turn.sourceMessageId ?? '-'}`,
    user: String(turn.user || ''),
    assistant: String(turn.assistant || ''),
  }));
  const violations = [];
  for (const [index, line] of lines.entries()) {
    const refTokens = line.match(/msgRef=[^\s()（）]+/g) || [];
    const matches = refs.filter(({ tag }) => refTokens.includes(tag));
    if ((line.match(/msgRef/g) || []).length !== 1 || matches.length !== 1) {
      violations.push(`line-${index + 1}:missing-or-ambiguous-ref`);
      continue;
    }
    const quotes = [...line.matchAll(/「([^」]+)」|『([^』]+)』|“([^”]+)”|"([^"\n]+)"/g)]
      .map((match) => (match[1] ?? match[2] ?? match[3] ?? match[4] ?? '').trim())
      .filter(Boolean);
    if (!quotes.length) violations.push(`line-${index + 1}:not-a-quote`);
    if (quotes.some((quote) => ![matches[0].user, matches[0].assistant].some((text) => text.includes(quote)))) {
      violations.push(`line-${index + 1}:quote-not-in-ref`);
    }
    // 只绑定显式输入或回复标签。普通人名和代词不能证明发送者身份。
    // 无标签旧格式仍能验证来源轮次，但不因此宣称人物身份已被证明。
    const prefix = line.replace(/^\s*[-*]\s+/, '').split(/[「『“"]/, 1)[0].trim();
    const startsWithLabel = (name) => prefix.startsWith(name)
      && /^(?:说|说道|表示|[:：]|\s)/.test(prefix.slice(name.length));
    const input = [...new Set(['用户', '输入', ...inputNames])].some(startsWithLabel);
    const assistant = [...new Set(['助手', '回应', ...assistantNames])].some(startsWithLabel);
    if (input && assistant) violations.push(`line-${index + 1}:ambiguous-speaker`);
    else if ((input || assistant) && quotes.some((quote) => !matches[0][input ? 'user' : 'assistant'].includes(quote))) {
      violations.push(`line-${index + 1}:quote-not-in-speaker`);
    }
  }
  return { ok: violations.length === 0, violations };
}

module.exports = {
  MIN_VERIFIABLE_QUOTE_CHARS,
  collectQuoteEvidence,
  extractCardQuotes,
  renderQuoteEvidence,
  verifyCardQuotes,
  verifyCardQuoteRefs,
};

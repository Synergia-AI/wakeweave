// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../core/contracts/runtime-identity.cjs');

// 某些中转站把调用写入正文而不给结构化 tool_calls，桥会把调用误发给用户而没有执行工具。
// 常见形状有正文头部的调用和自造回执、结束标记后的调用串、以及截断的符号或工具名残渣。
// 历史里的运行账也可能被模型照抄到正文，需要在发送及入上下文前清理。
// 这些不是他要说给主人的话：发送和进上下文前剥掉。私聊工具轮里，能解析出参数、桥认识的调用，
// 交给原来的工具循环当真调用执行（去重、回执、私聊扣信那些保护照旧）；解析不了的只剥不执行。

const HAN = '\\u3400-\\u9fff\\uf900-\\ufaff';
const CALL_MARKER = /(?:🛠️?\s*)?\[调用工具[:：]\s*([A-Za-z_]\w*)\]\s*\(\s*args\s*[:：]\s*|(?:\b[a-z]{0,2}tools?_calls?|\bFunctions?)\s*[:：]\s*(?:([A-Za-z_]\w*)\s*(\(\s*)?(?=\{)|(?=\{))/gu;
const ECHO_CALL = /(?:^|\n)[ \t]*Functions?\s*[:：]\s*([A-Za-z_]\w*)[ \t]*\n[ \t]*Result\s*[:：][^\n]*(?=\n|$)/gu;
const ZH_CALL = /(?:职能|函数|工具)[:：][ \t]*([A-Za-z_]\w*)[ \t]*\n[ \t]*参数[:：][\s\S]*?(?:输出[:：][ \t]*[A-Za-z]{1,10}|(?=\n[ \t]*♡[ \t]*$)|$)/gu;
const RESULT_MARKER =/^\s*Result\s*[:：]\s*(?=\{)/u;
const LEDGER_OPEN = '〔桥记的心跳账';
const LEDGER_CLOSE = '〔心跳账完〕';
const LEDGER_LINE = new RegExp(String.raw`(?:^|\n)[ \t]*(?:${RegExp.escape(runtimeName('ledgerExperienceLabel'))}|经历指标：|${RegExp.escape(runtimeName('ledgerThoughtLabel'))}|驱动 [a-z]+ -?\d*\.?\d+[；：])`, 'u');
const HEART_LINE = /(?:^|\n)[ \t]*♡/gu;
// ♡ 后面只剩这些（括号、引号、横杠、半截英文单词），就是调用的残渣。
const TAIL_JUNK = /^[\s'"`[\]{}()\-,.:;_a-zA-Z]{1,60}$/u;
// 结束标记后的一整句英文仍可能是正文。残渣至少带括号、引号或带下划线的截断调用名。
const TAIL_JUNK_SIGN = /['"`[\]{}()]|^[a-z]*_[a-z_]*$/u;

// 围栏、行内代码或中文引号里的调用常用来讨论问题，执行它们会产生误投递。
// 这些范围里的标记不认、不剥。直引号 " 不算：真病例的参数里全是直引号。中文引号只认同一行里成对的。
function quotedRanges(text) {
  const ranges = [];
  for (const m of text.matchAll(/```[\s\S]*?(?:```|$)|`[^`\n]+`|“[^”\n]*”|「[^」\n]*」|『[^』\n]*』/gu)) {
    ranges.push([m.index, m.index + m[0].length]);
  }
  return ranges;
}
function insideRanges(ranges, index) {
  return ranges.some(([start, end]) => index > start && index < end);
}

// 从 start 处的 { 开始找配对的 }，字符串里的括号不算。找不到返回 -1。
function matchBrace(text, start) {
  if (text[start] !== '{') return -1;
  let depth = 0;
  let quote = null;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"') { quote = ch; continue; }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) return ch === '}' ? i : -1;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

// 先当 JSON 读；不行就给没加引号的键补上引号再读（值必须本来就是 JSON 值）。都不行返回 null。
function parseLooseObject(source) {
  try { const value = JSON.parse(source); return value && typeof value === 'object' && !Array.isArray(value) ? value : null; } catch (_) { /* 往下试 */ }
  let out = '';
  let quote = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      out += ch;
      if (ch === '\\') { out += source[i + 1] ?? ''; i += 1; } else if (ch === '"') quote = false;
      continue;
    }
    if (ch === '"') { quote = true; out += ch; continue; }
    const key = /^([A-Za-z_]\w*)(\s*):/u.exec(source.slice(i));
    if (key && /[{,]\s*$/u.test(out)) {
      out += `"${key[1]}"${key[2]}:`;
      i += key[0].length - 1;
      continue;
    }
    out += ch;
  }
  try { const value = JSON.parse(out); return value && typeof value === 'object' && !Array.isArray(value) ? value : null; } catch (_) { return null; }
}

// 尾部形状也可能是正文的闭括号。跳过引用和字符串，从左向右配对，只剪剩余的残渣。
function unmatchedTailStart(text, start) {
  const stack = [];
  const ranges = quotedRanges(text);
  let range = 0;
  let cut = start;
  for (const token of text.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[[\]{}]/gu)) {
    const { index, 0: ch } = token;
    while (range < ranges.length && ranges[range][1] <= index) range++;
    if (range < ranges.length && ranges[range][0] <= index) continue;
    if (ch === '{' || ch === '[') stack.push(ch);
    else if (ch === '}' || ch === ']') {
      if (stack.at(-1) === (ch === '}' ? '{' : '[')) {
        stack.pop();
        if (index >= start) cut = index + 1;
      } else {
        if (index >= start) return cut;
        stack.length = 0;
      }
    }
  }
  return null;
}

function lastHeartIndex(text) {
  let index = -1;
  for (const match of text.matchAll(HEART_LINE)) index = match.index + match[0].indexOf('♡');
  return index;
}

// 返回 { text, calls:[{ name, args|null }], changed, removed:{ calls, ledger, tail } }。
// 只认私聊那种带 ♡ 收尾行、或以调用开头的正文；群聊 JSON、心跳合同 JSON 原样不动。
function extractTextToolCalls(value) {
  const original = String(value ?? '');
  const removed = { calls: 0, ledger: 0, tail: 0 };
  const calls = [];
  if (/^\s*[{[]/u.test(original)) return { text: original, calls, changed: false, removed };

  // 一、调用本体（连同它后面编出来的 Result）
  let text = '';
  let cursor = 0;
  const quoted = quotedRanges(original);
  CALL_MARKER.lastIndex = 0;
  for (let match = CALL_MARKER.exec(original); match; match = CALL_MARKER.exec(original)) {
    if (match.index < cursor) continue;
    if (insideRanges(quoted, match.index)) continue;
    const explicitName = match[1] || match[2] || null;
    const parenWrapped = Boolean(match[1] || match[3]);
    const braceAt = match.index + match[0].length;
    const end = matchBrace(original, braceAt);
    if (end < 0) {
      // 截断的半截调用：从标记剥到这一段结束（下一个空行或全文末尾）。
      const stop = original.indexOf('\n\n', braceAt);
      text += original.slice(cursor, match.index);
      cursor = stop < 0 ? original.length : stop;
      calls.push({ name: explicitName || 'tool_call', args: null });
      removed.calls += 1;
      CALL_MARKER.lastIndex = cursor;
      continue;
    }
    let after = end + 1;
    if (parenWrapped) {
      const closeParen = original.slice(after).match(/^\s*\)/u);
      if (closeParen) after += closeParen[0].length;
    }
    const result = RESULT_MARKER.exec(original.slice(after));
    if (result) {
      const resultEnd = matchBrace(original, after + result[0].length);
      if (resultEnd > 0) after = resultEnd + 1;
    }
    const trailingClose = original.slice(after).match(/^[ \t]*['"\-\]})]+(?=\s|$)/u);
    if (trailingClose) after += trailingClose[0].length;
    const parsedObj = parseLooseObject(original.slice(braceAt, end + 1));
    if (explicitName) {
      calls.push({ name: explicitName, args: parsedObj });
    } else if (parsedObj && typeof parsedObj.name === 'string' && /^[A-Za-z_]\w*$/u.test(parsedObj.name)) {
      const rawArgs = parsedObj.arguments ?? parsedObj.args ?? parsedObj.parameters ?? null;
      const resolvedArgs = typeof rawArgs === 'string'
        ? parseLooseObject(rawArgs)
        : (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : null);
      calls.push({ name: parsedObj.name, args: resolvedArgs });
    } else {
      calls.push({ name: 'tool_call', args: null });
    }
    removed.calls += 1;
    text += original.slice(cursor, match.index);
    cursor = after;
    CALL_MARKER.lastIndex = after;
  }
  text += original.slice(cursor);

  // 一点五、没带参数的回声：开头「Functions: xxx」下一行「Result: OK」；♡ 后面「职能：xxx 参数：…… 输出：OK」。
  // 这两种参数不是 JSON（后一种是 Python 写法），只剥不执行。
  for (const re of [ECHO_CALL, ZH_CALL]) {
    const quotedNow = quotedRanges(text);
    text = text.replace(re, (whole, name, offset) => {
      if (insideRanges(quotedNow, offset + whole.search(/\S/u))) return whole;
      calls.push({ name, args: null }); removed.calls += 1; return '\n';
    });
  }

  // 二、照抄的心跳账：从开头标记（没有标记就从第一行账）剥到 ♡ 之前或「心跳账完」之后。
  const open = text.indexOf(LEDGER_OPEN);
  const close = text.lastIndexOf(LEDGER_CLOSE);
  if (open >= 0 || close >= 0) {
    let start = open;
    if (start < 0) {
      const line = LEDGER_LINE.exec(text.slice(0, close));
      start = line ? line.index : close;
    }
    const heart = lastHeartIndex(text);
    const stop = heart > start ? heart : (close >= start ? close + LEDGER_CLOSE.length : text.length);
    text = `${text.slice(0, start).trimEnd()}\n\n${text.slice(stop)}`;
    removed.ledger += 1;
  }

  // 三、♡ 后面或无 ♡ 短句末尾粘着的括号残渣
  const heart = lastHeartIndex(text);
  if (heart >= 0) {
    const tail = text.slice(heart + 1);
    if (tail.trim() && TAIL_JUNK.test(tail.trim()) && TAIL_JUNK_SIGN.test(tail.trim())) { text = text.slice(0, heart + 1); removed.tail += 1; }
  } else {
    const tailMatch = /(?:['"\-]\s*)?(?:\]\s*\}+|\}\s*\]+|\}{2,})\s*$/u.exec(text);
    const cut = tailMatch ? unmatchedTailStart(text, tailMatch.index) : null;
    if (cut !== null) {
      text = text.slice(0, cut);
      removed.tail += 1;
    }
  }

  // 账剥掉以后，账前账后各一个 ♡ 会挨在一起，留一个。
  text = text.replace(/♡[ \t]*(?:\n[ \t]*)+♡/gu, '♡');
  text = text.replace(/[ \t]+\n/gu, '\n').replace(/\n{3,}/gu, '\n\n').trim();
  if (lastHeartIndex(original) < 0 && removed.calls > 0 && !text) {
    return { text: '', calls, changed: true, removed };
  }
  // 剥完要是什么正文都没了，就别动它，交给原来的空回、安全模板那几层去判。
  if (!new RegExp(`[${HAN}]`, 'u').test(text)) return { text: original, calls: [], changed: false, removed: { calls: 0, ledger: 0, tail: 0 } };
  return { text, calls, changed: text !== original, removed };
}

module.exports = { extractTextToolCalls, parseLooseObject, matchBrace };

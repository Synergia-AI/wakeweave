// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 某些渠道会把自己追加的工具调用格式指令复述在回复开头。
// 发送和写历史前剥掉这段渠道控制文字，避免误作角色正文。
// 只剥回复开头连续出现的这些行；正文中间出现同样的句子不动（那可能是他在引用或讨论它）。
const WRAPPER_LINE_FINGERPRINTS = Object.freeze([
  'The text inside the tool call will be your final reply',
  'Your final reply should be exactly the text to send to the user',
  'You cannot use any JSON or Markdown specific wrappers',
  'No explanation is needed before or after the tool call',
  'Take the whole conversation context into account and generate the most appropriate response',
  'Your generation should be in the same language as the user',
  'The length of the final output should be appropriate for the current context',
]);

function isWrapperLine(line) {
  const text = String(line || '').trim();
  return WRAPPER_LINE_FINGERPRINTS.some((fingerprint) => text.startsWith(fingerprint));
}

function stripProviderWrapperLeak(value) {
  const original = String(value ?? '');
  const lines = original.split(/\r?\n/u);
  let index = 0;
  let removed = 0;
  while (index < lines.length && (isWrapperLine(lines[index]) || (removed && !lines[index].trim()))) {
    if (isWrapperLine(lines[index])) removed += 1;
    index += 1;
  }
  // 至少两行命中才算渠道模板，单独一句不剥，避免误伤。
  if (removed < 2) return { text: original, changed: false, removedLines: 0 };
  return { text: lines.slice(index).join('\n').replace(/^\s+/u, ''), changed: true, removedLines: removed };
}

// 中转站把上游流拼成非流式正文时，可能每隔二三十字插入一个换行，甚至拆开词语。
// 段首段尾还会粘上碎字，导致结束标记失效并续写出同样的坏断行。
// 发送和写历史前修复。至少四处类似断行才推定正文拼接出错。
const HAN = '\\u3400-\\u9fff\\uf900-\\ufaff';
const HANGUL = '\\u1100-\\u11ff\\u3130-\\u318f\\uac00-\\ud7af';
const BROKEN_LINE = new RegExp(`(?<=[${HAN}，、“‘「『（])\\n(?!\\n)(?=[${HAN}，、。！？：；”’」』）])`, 'gu');
const KEEP_LINE_BEFORE = /^(?:\s*(?:[-*+#>|`]|\d+[.、)）])|♡\s*$)/u;
const HEART_WITH_JUNK = new RegExp(`(^|\\n)♡[^\\n${HAN}]{0,6}?[${HANGUL}]+[^\\n${HAN}]{0,4}$`, 'u');
const LEADING_HANGUL_JUNK = new RegExp(`^(\\s*)[${HANGUL}]{1,4}(?=[${HAN}“「『（])`, 'u');

// 中转站可能把上游错误说明当正文返回（finish_reason=content_filter），后续续写又能生成正常正文。
// 若说明之后有正文，剥除说明再发。整条只有说明时走 candidate-output.js 的错误模板重抽。
const { stripGeminiErrorBanners } = require('../providers/openai-compatible/provider-error-envelope.js');

function isDegenerateRun(line) {
  const chars = Array.from(String(line || '').trim());
  if (chars.length < 120 || new RegExp(`[${HAN}]`, 'u').test(chars.join(''))) return false;
  for (let unit = 1; unit <= 12; unit++) {
    if (chars.length < unit * 20) break;
    // 末尾被截断的那半个花样不算数。
    if (chars.slice(0, chars.length - unit).every((char, index) => char === chars[index % unit])) return true;
  }
  return false;
}

function repairStationTextArtifacts(value) {
  const original = String(value ?? '');
  let text = original;
  let rejoinedLines = 0;
  const broken = (text.match(BROKEN_LINE) || []).length;
  if (broken >= 4) {
    const lines = text.replace(/\n{3,}/gu, '\n\n').split('\n');
    text = lines[0];
    for (let i = 1; i < lines.length; i++) {
      const prev = lines[i - 1];
      const line = lines[i];
      const lone = prev !== '' && line !== '';
      if (lone && !KEEP_LINE_BEFORE.test(line) && !/^\s*```/u.test(prev)) { text += line; rejoinedLines += 1; } else { text += `\n${line}`; }
    }
  }
  let junk = 0;
  const banner = stripGeminiErrorBanners(text);
  if (banner.banners && new RegExp(`[${HAN}]`, 'u').test(banner.text)) { text = banner.text.replace(/^\s+/u, ''); junk += banner.banners; }
  // 同一条线：正文写完、♡ 也收好了，后面又刷出一行「º°¨°º©©」重复九百多遍（6581 字），
  // 整条变成 8427 字，被拆成好几个气泡发给主人。模型卡在一个花样上停不下来，不是他要说的话：
  // 末尾那几行要是一个不带汉字的短花样（12 个字以内）连着重复 20 次以上、整行 120 字以上，整行剥掉；他自己刷一排 ♡ 或～～不会到这个长度。
  // 刷屏那行后面又被续写补了一行 ♡ 的，♡ 留着，把它前面的刷屏行剥掉。
  {
    const lines = text.trimEnd().split('\n');
    const heart = lines.length > 1 && /^\s*♡\s*$/u.test(lines.at(-1)) ? lines.pop() : null;
    let stripped = 0;
    while (lines.length > 1 && (isDegenerateRun(lines.at(-1)) || (stripped && !lines.at(-1).trim()))) {
      if (lines.at(-1).trim()) stripped += 1;
      lines.pop();
    }
    if (stripped) {
      const body = lines.join('\n').trimEnd();
      text = heart && !/(?:^|\n)♡$/u.test(body) ? `${body}\n\n♡` : body;
      junk += stripped;
    }
  }
  const trimmed = text.trimEnd();
  if (HEART_WITH_JUNK.test(trimmed)) { text = trimmed.replace(HEART_WITH_JUNK, '$1♡'); junk += 1; }
  if (LEADING_HANGUL_JUNK.test(text)) { text = text.replace(LEADING_HANGUL_JUNK, '$1'); junk += 1; }
  return { text, changed: text !== original, rejoinedLines, junk };
}

module.exports = { WRAPPER_LINE_FINGERPRINTS, stripProviderWrapperLeak, repairStationTextArtifacts, stripGeminiErrorBanners };

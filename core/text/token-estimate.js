// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 文字的 token 估算（汉字按 1、其余多字节字符按半个、ASCII 按四分之一计）。
// 上下文记账、历史窗口、折叠、agy 交接都拿它估长度，是全引擎最底层的通用件，不属于哪一个模块；
// 原来写在 core/history/history-round-projection.js 里，core/turn 为了估长度得经过历史仓库。原样搬到 core/text。

// Quarter-token counts add across code-point boundaries; round only once per text.
const cjk = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u;
const weightsByPage = [];

function unicodeWeight(point) {
  const page = point >>> 8;
  const weights = weightsByPage[page] ??= new Uint8Array(256);
  const slot = point & 0xff;
  return weights[slot] || (weights[slot] = cjk.test(String.fromCodePoint(point)) ? 4 : 2);
}

function tokenWeightQuarters(value) {
  // 保留旧调用可传入的迭代对象。引擎热路径只传字符串。
  if (typeof value !== 'string') return iterableWeightQuarters(value);
  let quarters = 0;
  // 直接扫码点，不为每个字分配临时字符串和正则。分类只对首次遇见的码点执行。
  for (let index = 0; index < value.length; index++) {
    const point = value.codePointAt(index);
    quarters += point < 0x80 ? 1 : unicodeWeight(point);
    if (point > 0xffff) index++;
  }
  return quarters;
}

function iterableWeightQuarters(value) {
  let quarters = 0;
  for (const char of value) {
    if (cjk.test(char)) quarters += 4;
    else quarters += Buffer.byteLength(char, 'utf8') > 1 ? 2 : 1;
  }
  return quarters;
}

function estimateTokens(text) {
  return Math.max(1, Math.ceil(tokenWeightQuarters(String(text || '')) / 4));
}

module.exports = { estimateTokens, tokenWeightQuarters };

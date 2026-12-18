// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const names = require('./names.js');

// 单次示例连发的阶段编号与条数上限。
const concludingIndex = 3;
const maxMessages = 5;

function burstInstruction(index) {
  const phase = index < concludingIndex ? '继续分享，留好下一条的衔接。' : '用清楚的一句话收束这次分享。';
  return `【主动分享 · 第 ${index} 条】给 ${names.owner} 写一条完整私聊，放进 publicText。`
    + `从当前情境出发，接续这次已经发过的消息。${phase}\n`
    + `按自然段写，长回复在最后一行写 ♡。后续连续写至收束为止，最多 ${maxMessages} 条。`;
}

function burstRepairHint(index) {
  const phase = index < concludingIndex ? '接续前文。' : '写清楚分享的收尾。';
  return `第 ${index} 条的 publicText 需要包含发给 ${names.owner} 的一条完整私聊。${phase}`;
}

module.exports = Object.freeze({ burstInstruction, burstRepairHint });

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 整点心跳可能先由 send_to_chat 准备私信，随后又把同一封信提交为合约正文，
// 原来只在去掉空白后一字不差才算同一封，差一个字就两封都发——多数是前一封正好是后一封的前半截。
// 现在去掉空白和标点后，开头相同的部分占短的那封一半以上、且不少于 20 字，就算同一封信。
// 开头不一样的（一条「第 X 卷写好了」加一封信）照旧是两封。
const letterKey = value => String(value ?? '').replace(/[\s\p{P}\p{S}]+/gu, '');
function sameHeartbeatLetter(a, b) {
  const x = letterKey(a), y = letterKey(b);
  if (x === y) return true;
  const shorter = Math.min(x.length, y.length);
  let common = 0;
  while (common < shorter && x[common] === y[common]) common++;
  return common >= 20 && common * 2 >= shorter;
}

module.exports = { letterKey, sameHeartbeatLetter };

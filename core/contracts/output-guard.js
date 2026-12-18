// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// output-guard.js —— OutputGuard 接口：一轮的候选正文交给谁去「看一眼、修一下」。
//
// core/turn 的工具循环、收尾续写、协议纠正、落盘这几步都要检查模型交回来的正文，
// 检查的规矩（♡ 结束标记、续写拼接、写进正文的工具调用、渠道包装泄漏）归 safety，
// 所以 core/turn 只认这个形状，实现由入口（apps/engine/composition）注入。
//
// 形状（四个方法，全部同步、纯函数式，不碰网络和磁盘）：
//   hasCompletionMarker(text) → boolean
//       私聊长回复的完整性凭证在不在（现在的实现：全文最后单独一行 ♡）。
//   mergeContinuation(previousText, continuationText) → string
//       续写接回前文，去掉两段之间重叠的那一截。
//   extractTextToolCalls(text) → { text, calls: [{ name, args }], changed, removed: { calls, ledger, tail } }
//       模型写进正文的工具调用和残渣：剥掉后的正文、能认出来的调用、各类剥掉了几处。
//   stripWrapper(log, candidate, phase) → candidate
//       候选 { text, … } 去掉渠道控制层包装、碎字和正文里的工具调用；只剩包装时抛 code=PROVIDER_WRAPPER_ONLY。
//       log 可以是 null；phase 只进日志。
//
// 用法：入口拿一个实现，先过 assertOutputGuard，再当端口交给 core/turn。

const OUTPUT_GUARD_METHODS = Object.freeze(['hasCompletionMarker', 'mergeContinuation', 'extractTextToolCalls', 'stripWrapper']);

/** 缺方法就抛 TypeError（写明缺哪个），齐了原样返回，方便写成 `const guard = assertOutputGuard(impl)`。 */
function assertOutputGuard(guard) {
  if (!guard || typeof guard !== 'object') throw new TypeError('OutputGuard 必须是对象');
  const missing = OUTPUT_GUARD_METHODS.filter((name) => typeof guard[name] !== 'function');
  if (missing.length) throw new TypeError(`OutputGuard 缺方法：${missing.join('、')}`);
  return guard;
}

module.exports = { OUTPUT_GUARD_METHODS, assertOutputGuard };

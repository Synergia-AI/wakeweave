// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// drawing.js —— Drawing 接口：core/turn 这一轮要不要给画图工具、画出来的图怎么交给模型看。
//
// 画图服务（常驻进程、审图目录、视觉复核）归 tools/drawing；core/turn 只在两处碰到它：
// 挑本轮工具时问一句「这轮有没有画图工具」（turn-tool-capabilities.js），
// 执行完 draw_image 以后把结果拆成「给模型的工具结果」和「附带的看图消息」（tool-exchange.js）。
// 实现由入口（apps/engine/composition）注入。request / review
// 现在 core/turn 不直接调（模型经工具调），没有放进来。
//
// 形状：
//   toolForTurn(request, runtime) → tool | null | undefined
//     request 是这一轮的请求上下文，runtime 是自主回合（心跳）的能力对象或 null；没有画图工具就返回空值。
//   extractVisual(toolResult) → { result, message }
//     result 是写回工具往来的那份结果，message 是要追加在工具结果后面的看图消息（没有就是 null）。

const DRAWING_METHODS = Object.freeze(['toolForTurn', 'extractVisual']);

/** 缺方法就抛 TypeError，齐了原样返回。 */
function assertDrawing(drawing) {
  if (!drawing || typeof drawing !== 'object') throw new TypeError('Drawing 必须是对象');
  const missing = DRAWING_METHODS.filter((name) => typeof drawing[name] !== 'function');
  if (missing.length) throw new TypeError(`Drawing 缺方法：${missing.join('、')}`);
  return drawing;
}

module.exports = { DRAWING_METHODS, assertDrawing };

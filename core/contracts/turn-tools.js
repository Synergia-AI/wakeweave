// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// turn-tools.js —— Tool 接口（core/turn 这一侧真用到的那一小块）：工具这边回答 core/turn 的两个问题。
//
// 工具本身（定义、执行、权限、证据格式）归 tools/；core/turn 的工具挑选和工具往来只需要知道：
// 这一轮是不是用户本人的工具轮（给不给本机工具、记不记工具回执），
//   一次网页工具调用有没有拿到可用的证据（群里「说查了却没查」那道闸看它）。
// 实现由入口（apps/engine/composition）注入。
// definition / permitted / invoke / effectClass 是工具注册那一层的事，core/turn 现在不直接调，没有放进来。
//
// 形状：
//   isOwnerTurn(context) → boolean
//     context 是这一轮的请求上下文（trustZone、senderId、senderIsBot、groupOwnerToolRequest……）。
//   evidence(toolName, result) → { completed: boolean, … } | null
//     这个工具的结果算不算拿到了证据；不认识的工具返回 null。

const TURN_TOOLS_METHODS = Object.freeze(['isOwnerTurn', 'evidence']);

/** 缺方法就抛 TypeError，齐了原样返回。 */
function assertTurnTools(tools) {
  if (!tools || typeof tools !== 'object') throw new TypeError('Tool 接口实现必须是对象');
  const missing = TURN_TOOLS_METHODS.filter((name) => typeof tools[name] !== 'function');
  if (missing.length) throw new TypeError(`Tool 接口实现缺方法：${missing.join('、')}`);
  return tools;
}

module.exports = { TURN_TOOLS_METHODS, assertTurnTools };

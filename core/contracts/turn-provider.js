// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// turn-provider.js —— Provider 接口（工具循环这一侧要的那一小块）：把这一次迭代的请求交出去，拿回一份 chat completion。
//
// core/turn 的工具循环（turn-tool-loop.js）只需要「把请求发出去」这一件事：常规候选走 requestTurn（可以走群链降级），
// 空回兜底、换站、工具收尾这类后续请求走 requestFollowup（由调用方指定消息、工具和路由）。
// 选站、降级、群链冷却、超时这些归 providers，由入口（apps/engine/composition）按后端选好实现注入。，只放工具循环现在真用到的方法；
// stream / listModels / setModel / describeModels / health 等调用方出现了再加。
//
// 形状：
//   requestTurn(request, callProvider) → Promise<completion>
//     request：{ requestMessages, effectiveTools, onContent, modelOverride, responseRouting,
//                isGroupContext, requestedModelOverride, slowGroupPrimary }
//       requestMessages 是这一次要发的消息视图（收口轮是去工具化的那份），重试、降级都必须发这同一份。
//     callProvider(callKind, operation)：core 给的记账口子。实现每发一次真实请求都要包在它里面
//       （callKind 如 'candidate'、'candidate-stream'、'group-main-fallback'），这一轮的尝试时间线和用量作用域靠它。
//     completion：OpenAI 兼容的 { choices: [{ message, finish_reason }], usage, _providerMeta }。
//   requestFollowup({ callKind, requestMessages, effectiveTools, modelOverride, responseRouting }) → Promise<completion>
//     在调用方已开启的 callKind 记账作用域内，按给定路由发一次非流式请求。原样传递消息、模型和工具；
//     effectiveTools 缺省即无工具。借用指定站、强制正文等约束随 responseRouting 传入，不再走候选降级。
//   失败时抛错（错误对象原样交回工具循环）。

const TURN_PROVIDER_METHODS = Object.freeze(['requestTurn', 'requestFollowup']);

/** 缺方法就抛 TypeError，齐了原样返回。 */
function assertTurnProvider(provider) {
  if (!provider || typeof provider !== 'object') throw new TypeError('Provider 必须是对象');
  const missing = TURN_PROVIDER_METHODS.filter((name) => typeof provider[name] !== 'function');
  if (missing.length) throw new TypeError(`Provider 缺方法：${missing.join('、')}`);
  return provider;
}

module.exports = { TURN_PROVIDER_METHODS, assertTurnProvider };

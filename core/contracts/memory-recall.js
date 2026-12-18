// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// memory-recall.js —— MemoryBackend.recall 接口：这一轮的自动召回（一块上下文文字 + 一张回执）和回执上报。
//
// 召回本身（Hub 检索、渲染、话题窗）和回执落到哪里归 memory/recall；core/turn 只做两件事：
//   准备上下文时要一块召回文字和它的回执（foreground-turn-context.js），
//   请求真的发出去、或者失败了，按阶段把回执报回去（foreground-turn.js），好让记忆服务知道这一轮带了哪些记忆。
// 实现由入口（apps/engine/composition）注入。Hub 和本地实现都未配置时端口里给 null，调用方就不召回。
// MemoryBackend 拆成三个小接口里的 Recall 那一个，只放这两个方法。
//
// 形状：
//   contribute(turn) → Promise<{ block: string, receipt: object | null }>
//     turn 同 ContextContributor（这里读 context、recallText、ownerIds、log）。
//     ownerIds 是当前轮的只读集合，本地实现用它校验私聊发送者。
//     没召回到时 block 是 ''、receipt 是 null；本地实现命中时 receipt 也为 null。
//   submitReceipt(receipt, stage, options) → Promise<boolean>
//     stage 现在有 'adapter_rendered'、'provider_submitted'；options：{ log, failureReason? }。不抛错（失败只记日志）。

const MEMORY_RECALL_METHODS = Object.freeze(['contribute', 'submitReceipt']);

/** 缺方法就抛 TypeError，齐了原样返回。 */
function assertMemoryRecall(recall) {
  if (!recall || typeof recall !== 'object') throw new TypeError('MemoryBackend.recall 必须是对象');
  const missing = MEMORY_RECALL_METHODS.filter((name) => typeof recall[name] !== 'function');
  if (missing.length) throw new TypeError(`MemoryBackend.recall 缺方法：${missing.join('、')}`);
  return recall;
}

module.exports = { MEMORY_RECALL_METHODS, assertMemoryRecall };

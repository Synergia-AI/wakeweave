// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// memory-context.js —— MemoryBackend 的 ContextCompiler 那一小块：把这一轮要带的记忆渲染成系统提示里的记忆段。
//
// 记忆快照、摘要兜底、覆盖证明、「记忆系统怎么用」的说明、事项账，这些都归 memory/context；
// core/turn（foreground-turn-context.js）只把预算和手里的零件交过去，拿回几块文字，按位置拼进系统提示，
// 也原样交给 agy 那条线。实现由入口（apps/engine/composition）经前台端口 memory.buildContext 注入。
// （一轮的上下文由 core 自己去各记忆模块拉 → 改成注入）。
//
// 形状：
//   buildContext(args) → { memoryBlock, memoryManual, uncoveredSummaryBlock, followupBlock, compiledMemory }
//     args：{ readSnapshot, usesVerifiedCards, summaryHistory, memoryCards, targetTokens, reservedTokens,
//             followups, recallEventTool, searchMemoryTool, log }
//     前四块都是字符串（没有就是 ''）；compiledMemory 是记忆快照对象（没有快照时是 null / undefined）。
//     同步返回；快照里混进控制面文字时抛错（不带着脏记忆发请求）。

const MEMORY_CONTEXT_METHODS = Object.freeze(['buildContext']);

/** 缺方法就抛 TypeError，齐了原样返回。 */
function assertMemoryContext(memoryContext) {
  if (!memoryContext || typeof memoryContext !== 'object') throw new TypeError('MemoryBackend.ContextCompiler 必须是对象');
  const missing = MEMORY_CONTEXT_METHODS.filter((name) => typeof memoryContext[name] !== 'function');
  if (missing.length) throw new TypeError(`MemoryBackend.ContextCompiler 缺方法：${missing.join('、')}`);
  return memoryContext;
}

module.exports = { MEMORY_CONTEXT_METHODS, assertMemoryContext };

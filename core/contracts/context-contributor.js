// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// context-contributor.js —— ContextContributor 接口：给这一轮系统提示贡献一块「只进这一次请求、不进历史」的文字。
//
// 一轮的上下文里有几块是从记忆和观察那边现拿的：Hub 自动召回、状态卡、手表、关怀。它们归 memory/，
// core/turn（foreground-turn-context.js）只按名字向各自的贡献者要一块文字，放到固定的位置上（位置影响前缀缓存，
// 见那个文件里的注释，所以不是「按顺序拼起来」，而是按名字取）。实现由入口（apps/engine/composition）注入。
// 
//
// 形状：
//   contribute(turn) → string | Promise<string>
//     turn：{ context, autonomous, ownerIds, recallText, log }（各贡献者只读自己要的字段）。
//     返回这一块的全文（要带前导换行和标题，调用方原样拼接）；没有就返回 ''。
//     前台端口里的三个槽位约定：status、care 同步返回字符串；watch 返回 Promise（调用方 await）。
//
// Hub 召回多一样「回执」，形状见 memory-recall.js（它也是一个 ContextContributor）。

const CONTEXT_CONTRIBUTOR_METHODS = Object.freeze(['contribute']);

/** 缺方法就抛 TypeError，齐了原样返回。 */
function assertContextContributor(contributor) {
  if (!contributor || typeof contributor !== 'object') throw new TypeError('ContextContributor 必须是对象');
  const missing = CONTEXT_CONTRIBUTOR_METHODS.filter((name) => typeof contributor[name] !== 'function');
  if (missing.length) throw new TypeError(`ContextContributor 缺方法：${missing.join('、')}`);
  return contributor;
}

module.exports = { CONTEXT_CONTRIBUTOR_METHODS, assertContextContributor };

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/*
 * agy-model-groups.js —— agy 的模型组（冷却和额度读数按组记）
 *
 * agy 的额度按「模型组」各算各的（/usage 报告里的 groups；同组的模型共用 5 小时和每周两个额度）：
 *   gemini        Neon、Hydrogen、Flash、Carbon 等
 *   gemini-argon  模型名里有 argon 的（Argon 单独一份额度）
 *   third-party   模型名里有 claude 或 gpt 的
 * 额度报告里桶的 id 前缀对应关系：gemini-argon- → gemini-argon，3p- → third-party，其余 gemini- → gemini（先判 argon）。
 * 纯函数和常量，没有状态。
 */

const MODEL_GROUPS = Object.freeze(['gemini', 'gemini-argon', 'third-party']);

// 面板上给主人看的组名
const GROUP_LABELS = Object.freeze({ gemini: 'Gemini', 'gemini-argon': 'Argon', 'third-party': 'Claude/GPT' });

/** 模型 id → 模型组。认不出来的（含空）算 gemini：agy 上绝大多数模型在这一组。 */
function modelGroupOf(modelId) {
  const id = String(modelId || '').toLowerCase();
  if (id.includes('argon')) return 'gemini-argon';
  if (id.includes('claude') || id.includes('gpt')) return 'third-party';
  return 'gemini';
}

/** 额度报告里桶的 id → 模型组；认不出来返回 null。 */
function groupOfBucketId(bucketId) {
  const id = String(bucketId || '').toLowerCase();
  if (id.startsWith('gemini-argon-')) return 'gemini-argon';
  if (id.startsWith('3p-')) return 'third-party';
  if (id.startsWith('gemini-')) return 'gemini';
  return null;
}

function groupLabel(key) {
  return GROUP_LABELS[key] || String(key || '?');
}

module.exports = { MODEL_GROUPS, GROUP_LABELS, modelGroupOf, groupOfBucketId, groupLabel };

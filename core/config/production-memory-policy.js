// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { normalizeMemoryPolicy } = require('./memory-policy.js');

// 使用示例档案的语义实体键，显示名从所选人格包取用。
function createProductionMemoryPolicy(names) {
  return normalizeMemoryPolicy({
    agent: { entityId: 'agent', displayName: names.agent },
    owner: {
      entityId: 'owner',
      displayName: names.owner,
      disallowedDisplayNames: [names.ownerNickname],
      semanticDisallowedDisplayNames: [names.ownerNickname, names.semanticExcludedAliasA, names.semanticExcludedAliasB],
      namingSubjects: [names.ownerPronoun, names.agentPronoun, '我', '你', names.owner, '用户'],
    },
    sourceLabels: { input: '输入', assistant: names.agent },
  });
}

const PRODUCTION_MEMORY_POLICY = normalizeMemoryPolicy();
// 语义装配仍可用自己的实体目录，缺省由记忆策略提供使用者和角色。
const PRODUCTION_SEMANTIC_ENTITIES = Object.freeze([]);

module.exports = {
  PRODUCTION_MEMORY_POLICY,
  PRODUCTION_SEMANTIC_ENTITIES,
  createProductionMemoryPolicy,
};

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

module.exports = Object.freeze({
  STATUS_PROPOSAL_INTRO: '你负责核对带时间戳的一批用户消息，请判断',
  STATUS_PROPOSAL_EXACT_VALUES: 'symptom、doing、food 使用用户消息中确切出现的词。'
    + '例如「头有点晕，喝了水」中，症状和饮用分别形成两项，引用各自可核对的原句。',
  statusProposalEvidence: (at, text) => `[${at}] 用户发言：${text}`,

  STATUS_CONTEXT_RULE: '这些状态供你理解当前对话。只在相关时参考。',
  STATUS_SCENE_RULES: '续接虚构场景时沿用场景内已明确的时间与行动。现实近况以明确表达为依据。',
});

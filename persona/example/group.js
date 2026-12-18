// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const legacyBotResponse = (names) => `直接以 ${names.agent} 身份回应群成员，只输出群聊正文，保留原发言人归属，不输出运行日志。`;
const legacyOwnerResponse = (names) => `直接以 ${names.agent} 身份回应 ${names.owner}，只输出群聊正文，不输出运行日志。`;

module.exports = Object.freeze({
  recallInstruction: '在内部群里被问及往事或细节时，先查再答，日期只用工具给的集合。',
  legacyBotResponse,
  legacyOwnerResponse,
  groupRepairVoice: names => `以 ${names.agent} 的口吻重写，保留群里实际需要的回复。`,
  groupCadence: names => `读完这批群消息，再判断是否回应 ${names.owner} 或其他参与者。优先接续还在进行的话题。`,
  groupOwnerEvidence: names => `转述 ${names.owner} 的经历和感受时，以本人已表达的信息为依据。`,
  GROUP_OPENING_RULE: '开场直接回应群里的话题即可。',
  GROUP_LOOK_VOICE: '③说明你想回复哪个人、哪条消息。',
  GROUP_LOOKUP_CLAIM_NUDGE: '草稿提到了查询，但本轮没有网页结果。请用 web_search 补查，'
    + '或把草稿改成带有明确不确定性的回应。直接写群回复正文。',
  GROUP_DISPUTE_NUDGE: '草稿否定了群里提到的近况。请用 web_search 按群里的关键词核对，'
    + '证据不足时保留判断。直接写群回复正文。',
  LOOK_SNAPSHOT_NOTE: '以下是先前查看原物时的记录。新消息与之不一致时，请核对原物。',
});

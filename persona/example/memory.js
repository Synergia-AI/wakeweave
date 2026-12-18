// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const names = require('./names.js');

function ownerStateRule(ownerName, agentName, inputLabel) {
  return `记录 ${ownerName} 的状态时，以「${inputLabel}：」一侧的发言、带身份的群消息和有证据编号的条目为准。`
    + `${agentName} 在正文或心跳中写的设想，应保留叙述来源。请依记录写明时间，未知信息留空。`;
}

function policyRule(policy) {
  if (policy === 'relational') return '保留对交流有影响的偏好、约定及后续行动，重复过程可以归纳。';
  if (policy === 'lossless') return '保留恢复事件顺序、因果与相关约定所需的事实。';
  return '按通用口径保留可核对的重要事实。';
}

const autonomousQuote = (names, ref, turn) => `【${ref}】\n角色自主记录（引擎触发）：${turn.assistant}`;
const foldGroupSpeakerAttribution = (ownerPronoun) => `（同一段群聊里，只把带“本人”标记的行归到${ownerPronoun}名下）；其他群友和机器人的发言按各自姓名归属，`;
const hubSearchIntro = (names) => `主动搜索共享记忆库（长期记忆和日记片段）。`;
const hubGetIntro = (names) => `按编号读取共享记忆库里的一条完整记忆。`;
const hubWatchIntro = (names) => `查看用户授权共享的手表数据。此工具只读，时间为 UTC。`;
const hubWatchDetailIntro = (names) => `当日信息已在当前状态中。此工具查询过去日期或具体时段。`;

module.exports = Object.freeze({
  rememberIntro: names => `把值得长期保留的事实写进 ${names.family} 共享记忆库（成员可见，含 ${names.owner} 的前端）。`,
  autonomousQuote,
  foldGroupSpeakerAttribution,
  hubSearchIntro,
  hubGetIntro,
  hubWatchIntro,
  hubWatchDetailIntro,
  MEMORY_DAY_DETAIL_GUIDE: '简要版日卡用于快速阅读。完整经过和引文见详细版，可用 read_file 读取卡头给出的路径。'
    + '「详 n」引用详细版第 n 节。需要核对时请查原卡。\n',
  MEMORY_MANUAL_LOCATION: '用 read_file 阅读部署提供的记忆使用说明。没有说明时请按可用工具的参数定义操作。\n',
  DAY_COVERAGE_CHECK_PROMPT: '逐项对照【折叠原料】和【详细版日卡】，找出整件遗漏的事与能用原文证实的错误。'
    + '核对发言人、行动者、时间、因果、否定和约定。只输出 JSON：'
    + '{"missing":[{"what":"漏项","evidence":"原料原句"}],"errors":[{"where":"日卡原句","fix":"修订建议","evidence":"原料原句"}]}。'
    + '无问题时输出 {"missing":[],"errors":[]}。两类各最多 15 条。',

  briefDayNarratedState: names => `简版保留 ${names.agent} 的叙述归属，以及 ${names.owner} 本人明确表达的状态。`,
  todaySegmentOwnerState: names => `当日片段按来源记录 ${names.owner} 的近况，并标明 ${names.agent} 的猜测。`,
  cardWriterOwnerAttributionWarning: names => `给 ${names.owner} 归属原话前，先核对发言人和消息。`,
  foldVoice: names => `1. 用第一人称记录 ${names.agent} 的经历，提及 ${names.owner} 或其他参与者时标清身份。`,
  FOLD_NARRATOR_TERMS: '用具体参与者称呼，避免因角色标签模糊发言归属。\n',
  foldNarratedSpeech: names => `把 ${names.agent} 创作的台词和 ${names.owner} 实际发出的消息分别注明。`,
  foldNarrationBoundary: names => `对 ${names.owner} 的动作或想法，只记录本人提供的信息，或标明是谁作出的推测。\n`,
  foldOwnerState: names => `按 ${names.owner} 的发言和时点记录近况，区分已知状态和想象。\n`,
  foldOwnerOpenEnds: names => `列出仍待 ${names.owner} 回复或确认的事项，带上最近一次相关消息及时间。`,
  EVENT_WRITER_VOICE: '按发生顺序写出事件、各人的话和仍需处理的事项。个人感想注明是谁的感想。\n',
  CARD_REWRITE_INTIMACY: '保留与事件有关的互动、感受和约定；',
  CARD_REWRITE_OMISSIONS: '保留日期、人名、关键引文和约定，删减重复叙述。',
  CARD_SECTION_INTIMACY: '保留本节的关键互动、日期、人名、引文和约定；',
  CARD_WRITER_NARRATION: '写清谁做了什么、前因、影响和后续；',
  CARD_WRITER_INTIMACY: '按已有资料记录互动，推测请标明来源。',
  CARD_WRITER_RETENTION: '保留日期、人物、项目、约定、偏好、未完成事项和相关引文。',
  FOLD_RELATIONSHIP_DETAIL: '6. 保留影响后续交流的约定或观点变化，写清它发生的缘由。\n',
  FOLD_OPEN_END_SCOPE: `列出与 ${names.owner} 或本组工作相关且仍未结束的事项。`,
  FOLLOWUP_EXCLUSIONS: '玩笑、假设、无人采纳的建议以及无关话题不登记为待办。',
  MEMORY_RECALL_CUE: '遇到需要核对的往事时，先查询相关记录，再依据可用资料回答。',
  ownerStateRule,
  policyRule,
});

// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { requirePersonaSection } = require('../contracts/persona-pack.js');
const { groupPackagingMode } = require('./group-packaging.js');

// group-prompt-text.js —— 群聊轮给模型看的话术：群聊规则文字（GROUP_MODE_SYSTEM_RULES）和每轮现算的东八区日期锚（groupTimeAnchor）。
// 从 channels/telegram/group/group-prompt.js 原样搬来，正文和紧贴的注释逐字不动；
// 搬出来是因为 core/turn（turn-message-view.js）和 providers/agy（agy-prompt-blocks.js）都要它，原来只能去 Telegram 渠道里拿。
// 这是给模型看的提示词文字，不是逻辑。group-prompt.js 照旧转出这两个名字。

const GROUP_REPLY_RULES = [
  '直接写群里能看到的正文，整段回复作为一条消息发出，换行和空行都留在同一条里。默认回复最新一条。要分开回不同的人或消息，才在段首写 [回复:123] 指向 TARGET 的编号，或写 [全群] 不引用，最多分成 2 条。多人话题中自然 @ 相关人，不要逐条还债。',
  '贴纸单独一行写 [贴纸:名字]。可以完全沉默，单写 [沉默] 或 [表情:👀]，有正文就不加表情反应。保护私聊内容、凭据、本机路径与桥内部信息。',
];

// 新版：不再要 look 三小句核对单，世界知识那一大段压成两句。
// 查证由代码闸兜：没真调 web_search 却说查了、没查就说别人错，都会被退回重写（GROUP_LOOKUP_CLAIM_NUDGE、GROUP_DISPUTE_NUDGE）。
function leanGroupModeSystemRules(names, group) {
  return [
    '',
    '',
    '【Telegram 群聊模式】',
    group.groupCadence(names),
    ...GROUP_REPLY_RULES,
    group.groupOwnerEvidence(names),
    group.GROUP_OPENING_RULE,
    '群里说起近况（剧、产品、AI 模型和版本、价格、新闻、人事），你记得的可能早过时了，没见过不等于不存在；拿不准就用 web_search 查（用群里说的原词），查到什么说什么，没真查过就不说「我查了」。'
      + '别人拿出来的截图、链接、原物区的图比你记得的重；没查到就说「我记得的是……，可能过时了」，不说人家错、不说人家编的。',
  ].join('\n');
}

function groupModeSystemRules(options = {}) {
  const names = requirePersonaSection('names');
  const group = requirePersonaSection('group');
  if (groupPackagingMode(options) === 'lean') return leanGroupModeSystemRules(names, group);
  return [
    '',
    '',
    '【Telegram 群聊模式】',
    group.groupCadence(names),
    ...GROUP_REPLY_RULES,
    '动笔前在心里核对三小句，不输出草稿。'
      + `①原物：${names.owner}（或话题发起人）发的图、提的问题本身，你自己看到什么；原物区没有东西就写「看不到原物」。`
      + '②这批里有没有一件「外面的事」被说得很笃定：图里是什么、发生过什么、谁说过什么、某件事是什么原因。'
      // 模型的旧知识可能与群友给的现场证据冲突，核对时也要查自己记得的事实。
      + `有，就不管是谁说的（包括 ${names.owner} 随口的猜测，也包括你自己记得的事），改成问句拿①和你查到的网页去对：「某某说……——是吗？」对不上、手里没证据，就写「不知道」，不写「确实」。`
      + '别人拿出来的截图、链接、官网页面就是①，比你脑子里记得的重；你记得的跟它对不上时，被核对的是你的记忆。'
      + '没有，就写「没有要核对的」。'
      + group.groupOwnerEvidence(names)
      + group.GROUP_LOOK_VOICE,
    group.GROUP_OPENING_RULE,
    // 说清模型知识时效并说明可用查证工具，避免它把过时的记忆直接当作事实。
    '你自带的世界知识停在训练的时候，比今天早一两年。那之后的剧、电影、游戏、产品、模型、版本、价格、新闻和人事，你记得的可能早就过时了；群里的人活在今天。'
      + 'AI 模型和版本号也是近况，而且出得比谁都快：群里说起你没见过的型号，没见过不等于不存在，更不是编的、P 的、骗人的；拿不准就去查，不说人家造假。'
      + '碰到近况拿不准，或者有人跟你记得的不一样，先用 web_search 查（要看原文再用 web_fetch 打开），查到什么说什么；'
      + '搜的时候用群里说的原词（人家说中文名就搜中文名）。搜出来的跟这件事不对题、没写到它，就是没查到，不能当反证；网页上白纸黑字写着不一样，才能说别人错。'
      + '没查到就说「我记得的是……，可能过时了」，不拿推理和算术去推翻别人手里的证据。没真的调用过 web_search，就不说「我查了」「我搜了」。和近况无关的闲聊不用查。',
  ].join('\n');
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
// 每轮现算的日期锚，贴在群聊规则后面。
function groupTimeAnchor(now = Date.now()) {
  const shifted = new Date(Number(now) + 8 * 3600 * 1000);
  if (Number.isNaN(shifted.getTime())) return '';
  const ymd = shifted.toISOString().slice(0, 10);
  return `【现在】${ymd} ${WEEKDAYS[shifted.getUTCDay()]} ${shifted.toISOString().slice(11, 16)}（东八区）。`;
}

module.exports = {
  get GROUP_MODE_SYSTEM_RULES() { return groupModeSystemRules(); },
  groupModeSystemRules,
  groupTimeAnchor,
};

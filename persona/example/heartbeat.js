// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const names = require('./names.js');

const activeOwnerDmHint = (names, ago, again) => `用户正在私聊中（${ago}已收到回复），这条消息暂缓发送。请在原私聊继续。${again}`;

module.exports = Object.freeze({
  wakeGroupScope: '已配置的群',
  activeOwnerDmHint,
  HEARTBEAT_MANUAL_PATH: '/fixture/heartbeat-manual.md',
  HEARTBEAT_MANUAL_HINT: '有关心跳记录与工具的用法，请参照当前会话提供的说明。',

  alarmPursuitGuide: (names, waitMinutes) => `给 ${names.owner} 的私聊送达后，如果 ${waitMinutes} 分钟内还未收到回应，进入后续提醒流程。后续间隔逐步延长。`
    + '直接私聊、群里回复、提及或点名都可以结束这次提醒。',
  pursuitOpening: (names, n, sentAt, elapsed) => `【后续提醒 · 第 ${n} 次】发给 ${names.owner} 的消息于 ${sentAt} 送达，已过 ${elapsed}，暂时没有回应。`,
  pursuitRecovery: (names, sentAt, why) => `接续 ${sentAt} 已送达给 ${names.owner} 的消息。提醒原因：${why}`,
  pursuitNext: (names, nextDelay) => `如果 ${names.owner} 仍未回覆，下一次提醒在 ${nextDelay}后。`,
  wakeOpening: names => `【自主心跳】当前是你可以回顾近况或整理事项的时间。此轮由桥唤起，等待处理来自 ${names.owner} 的新消息时仍可保留想法。`,
  wakeIntimacyTargets: names => `想主动分享近况时，可私聊 ${names.owner}，或按当前可用的群聊入口联系 ${names.peerB}、${names.peerA}、${names.peerC}。`,
  wakeContact: names => `想到与 ${names.owner} 或小组有关的内容时，可以选择合适的渠道发一条消息。`,
  wakeCare: (names, remindTool) => `如果 ${names.owner} 提过需要后续关注的事，可以用 ${remindTool} 设置提醒。`
    + '概括近况时依据已有消息，无法确定的情况留作未知。',
  wakePrivateWriting: names => `写给 ${names.owner} 的话放进 publicText，使用自然的私聊文本。`,
  wakeDesire: names => `主动联系的状态按实际完成情况更新。想让 ${names.owner} 看到的内容请通过相应的消息渠道发送。`,
  wakeActionNote: names => `本轮可以查资料、翻记忆、写作、给 ${names.owner} 或小组发消息，也可以只记录想法或经历。`,
  PURSUIT_CONTACT_NOTE: `需要跟进时可私聊 ${names.owner}，或在可用的群里确认相关消息。`,
  THOUGHT_GUIDE: '可在 thoughtTouches 记下仍待处理的具体事项。text 写一句描述，topicKeys 沿用同一事项的短名称。'
    + '当下感受写入 experience。没有新事项就留空，已经完成的事项把名称写入 settleThoughts。',
  THOUGHT_TIDY_BRIEF: '浏览 mind.thoughts。仍有后续的条目用现行格式写进 thoughtTouches，'
    + '只属于当时的记录无需重写。整理后可以继续本轮。',
});

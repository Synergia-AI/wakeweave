// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createGroupBotRunState } = require('../../../../channels/telegram/group/group-bot-run-state.cjs');
const { createTelegramRouter } = require('../../../../channels/telegram/transport/bridge-message-router.cjs');

test('群路由、开场回执和表情共用一份计数，群关闭时不占额度', async () => {
  const chat = '-7', admitted = [], logs = [], wakes = [];
  const privateUsers = new Set(['1']);
  const groupWake = { enabled: () => false, reset: id => wakes.push(id) };
  const groupBotRuns = createGroupBotRunState({ privateUsers, groupWake, log: line => logs.push(line),
    openingMarks: new Map([['2', '💓']]) });
  const config = {};
  const noop = () => {};
  const route = createTelegramRouter({
    groups: { groupBotRuns, groupWake, ...groupBotRuns, readDynamicGroups: () => ({}), allowGroupIngress: () => true,
      groupFlow: { flowLimitFor: noop }, botLimits: { limitFor: noop }, rememberGroupPassive: noop,
      groupIngressHint: { start: noop, finish: noop }, deltaGroupContext: noop, advanceGroupContextCursor: noop,
      enqueueGroupMessage: async msg => admitted.push(msg.messageId) },
    commands: {}, telegram: { getIdentity: () => ({ botId: '9' }) },
    policy: { care: {}, PRIVATE_USERS: privateUsers, config, ALLOWED_GROUPS: new Map([[chat, { maxConsecutiveBotMessages: 1 }]]),
      OWNER_WORK_EXCLUDED_GROUPS: new Set(), isNonConversationalBotMessage: () => false },
    conversation: { telegramSemanticMessages: () => [] },
    media: { getTelegramMessageText: msg => msg.text, hasTelegramImages: noop, hasTelegramFiles: noop,
      downloadTelegramImages: async () => ({ images: [], notes: [] }), downloadTelegramFiles: async () => ({ files: [], notes: [] }),
      buildMessageTextWithAttachments: text => text },
  });
  const message = (id, text = '普通消息') => route({ message_id: id, chat: { id: -7, type: 'supergroup' },
    from: { id: 2, is_bot: true }, text }, { updateId: id });
  const reaction = (id, reactions) => ({ message_reaction: { chat: { id: -7 }, user: { id }, new_reaction: reactions } });

  await message(1);
  await message(2);
  assert.equal(groupBotRuns.get(chat), 2);
  groupBotRuns.handleReaction(reaction(3, [{ emoji: '♥' }]));
  groupBotRuns.handleReaction(reaction(1, []));
  assert.equal(groupBotRuns.get(chat), 2);
  const update = reaction(1, [{ emoji: '♥' }]);
  groupBotRuns.handleReaction(update);
  groupBotRuns.handleReaction(update);
  await message(3);
  await message(4, '💓 开场');
  await message(5);
  groupBotRuns.resetHeartbeatBotRun(chat, 4);
  groupBotRuns.resetHeartbeatBotRun(chat, 3);
  await message(6);
  assert.equal(groupBotRuns.get(chat), 2);
  config.groupsEnabled = false;
  await message(7);
  assert.equal(groupBotRuns.get(chat), 2);
  groupBotRuns.set('-8', 8);
  groupBotRuns.resetHeartbeatBotRun(chat, 8);
  assert.equal(groupBotRuns.get('-8'), 8);
  assert.deepEqual(wakes, [chat, chat, chat]);
  assert.deepEqual(admitted, [1, 3, 4, 5]);
  assert.deepEqual(logs, [
    '[reaction] owner 表情放行 chat=-7 emoji=♥ 连发计数 2 → 0',
    '[heartbeat-opening] chat=-7 message=4 bot run reset',
    '[heartbeat-opening] chat=-7 message=8 bot run reset',
  ]);
});

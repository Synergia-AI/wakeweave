// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { bridges } = require('../downtime/examples/bridge-profiles.json');

// 用示例显示名定位仍须走停机协议的桥键，独立于被测的命令白名单。
const bridgeIdsByDisplayName = Object.fromEntries(
  Object.entries(bridges).map(([id, profile]) => [profile.displayName, id]),
);
const exampleBridgeIds = Object.freeze({
  rawArchive: bridgeIdsByDisplayName['乔白'],
  durableInbox: bridgeIdsByDisplayName['顾野'],
  replay: bridgeIdsByDisplayName['闻舟'],
  guest: bridgeIdsByDisplayName['程溪'],
  unsupported: bridgeIdsByDisplayName['周芽'],
});

module.exports = Object.freeze({
  exampleBridgeIds,
  owner: '林禾',
  ownerSender: '阿禾',
  botSender: '松岚✨',
  observerDisplay: '松岚',
  agentBridge: 'songlan',
  guestBridge: 'chengxi',
  digestBridge: 'qiaobai',
  digestPersona: '乔白',
  inboxBridge: 'guye',
  inboxPersona: '顾野',
  homeTitle: '晨光小屋',
  secondaryHomeTitle: '晨光小屋分会场',
  loungeTitle: '林家的访客群',
  externalTitle: '示例工作组',
  pausedBridge: 'zhouya',
  resumedBridge: 'qiaobai',
  pausedDisplay: '小芽（zhouya）',
  resumedDisplay: '小白（qiaobai）',
  pausedDecision: '先把小芽的桥全部停了',
  pausedReason: '排序：先修松岚与闻舟',
  pausedUnit: 'com.example.zhouya-tether',
  pausedDir: 'fixtures/zhouya-tether',
  resumedDir: 'fixtures/qiaobai-tg-bridge',
  // 固定样例档案的六个桥键。
  exampleBridgeIdsHash: '4168e2d75f9ed85d6be5da8156a2b76d1e8a906eb3ff99b760204555c97146b9',
  // 固定协议文字中的署名按字节校验。
  defaultOwnerHash: '4b1b8aa3608a26da451ae0630d75b60ab1bc2dd229c41a80838fc7993e835c46',
});
